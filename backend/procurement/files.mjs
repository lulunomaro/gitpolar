/**
 * @file       files.mjs
 * @brief      图片与发票魔数检测、物料/申请单附件与孔位/铨洲6.8 DFM 清洗、上传下载缩略图、BOM 导入导出与 ZIP 打包。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { ZipFile } from 'yazl';
import { origin, originAliases } from '../config.mjs';
import { body, contentDisposition, fail, requireOrigin } from '../auth.mjs';
import { db, now } from '../store.mjs';
import { isFullSiteAdmin } from '../core/authz.mjs';
import { importItemLimit, importLimit, parseProcurementImport } from '../procurement-import.mjs';
import {
  disciplineIds,
  itemCategory,
  knownCategory,
  supportsTapping,
} from '../procurement-categories.mjs';
import { activeLine } from '../procurement-quotes.mjs';
import {
  SQL_IN_CHUNK,
  fileDirectory,
  fileLimit,
  imageExtensions,
  imageLimit,
  imageMimes,
  invoiceExtensions,
  invoiceImageMimes,
  invoiceLimit,
  invoiceStates,
  maxImageDimension,
  maxImagesPerItem,
  maxImagesPerRequest,
  maxQuantity,
  pdfMagic,
  pngMagic,
  thumbDirectory,
  thumbLimit,
  transaction,
} from './schema.mjs';
import {
  account,
  canQuote,
  integer,
  object,
  scope,
  summaryFrom,
  text,
  visible,
  visibleScope,
} from './roles.mjs';

export function loadItemImagesMap(itemIds) {
  const map = new Map();
  if (!itemIds?.length) return map;
  const uniqueIds = [...new Set(itemIds.filter(Boolean))];
  for (let start = 0; start < uniqueIds.length; start += SQL_IN_CHUNK) {
    const chunk = uniqueIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT im.item_id AS itemId, f.id, f.name, f.size, f.mime_type AS mimeType
        FROM pc_item_images im JOIN pc_files f ON f.id=im.file_id
        WHERE im.item_id IN (${placeholders})
        ORDER BY im.item_id, im.ordinal`)
      .all(...chunk);
    for (const r of rows) {
      if (!map.has(r.itemId)) map.set(r.itemId, []);
      map.get(r.itemId).push({
        id: r.id,
        name: r.name,
        size: r.size,
        mimeType: r.mimeType,
        url: `/api/procurement/files/${r.id}`,
      });
    }
  }
  return map;
}

export function loadRequestImagesMap(requestIds) {
  const map = new Map();
  if (!requestIds?.length) return map;
  const uniqueIds = [...new Set(requestIds.filter(Boolean))];
  for (let start = 0; start < uniqueIds.length; start += SQL_IN_CHUNK) {
    const chunk = uniqueIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT ri.request_id AS requestId, f.id, f.name, f.size, f.mime_type AS mimeType
        FROM pc_request_images ri JOIN pc_files f ON f.id=ri.file_id
        WHERE ri.request_id IN (${placeholders})
        ORDER BY ri.request_id, ri.ordinal`)
      .all(...chunk);
    for (const r of rows) {
      if (!map.has(r.requestId)) map.set(r.requestId, []);
      map.get(r.requestId).push({
        id: r.id,
        name: r.name,
        size: r.size,
        mimeType: r.mimeType,
        url: `/api/procurement/files/${r.id}`,
      });
    }
  }
  return map;
}

export function loadRequestInvoicesMap(requestIds) {
  const map = new Map();
  if (!requestIds?.length) return map;
  const uniqueIds = [...new Set(requestIds.filter(Boolean))];
  for (let start = 0; start < uniqueIds.length; start += SQL_IN_CHUNK) {
    const chunk = uniqueIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT inv.id, inv.request_id AS requestId, inv.file_id AS fileId,
        inv.invoice_no AS invoiceNo, inv.amount_cents AS amountCents, inv.note,
        inv.uploader_id AS uploaderId, inv.uploader_name AS uploaderName, inv.created_at AS createdAt,
        f.name AS fileName, f.size AS fileSize, f.mime_type AS mimeType
        FROM pc_request_invoices inv JOIN pc_files f ON f.id=inv.file_id
        WHERE inv.request_id IN (${placeholders})
        ORDER BY inv.created_at DESC, inv.rowid DESC`)
      .all(...chunk);
    for (const r of rows) {
      if (!map.has(r.requestId)) map.set(r.requestId, []);
      map.get(r.requestId).push({
        id: r.id,
        requestId: r.requestId,
        fileId: r.fileId,
        fileName: r.fileName,
        fileSize: r.fileSize,
        mimeType: r.mimeType,
        url: `/api/procurement/files/${r.fileId}`,
        downloadUrl: `/api/procurement/files/${r.fileId}?download=1`,
        invoiceNo: r.invoiceNo || '',
        amountCents: Number(r.amountCents || 0),
        note: r.note || '',
        uploaderId: r.uploaderId,
        uploaderName: r.uploaderName,
        createdAt: r.createdAt,
      });
    }
  }
  return map;
}

function purchaseUrl(value) {
  const link = text(value, '购买链接', 4096);
  if (!link) return '';
  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    fail(400, '购买链接格式无效。');
  }
  if (
    !/^https?:\/\//i.test(link) ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    /[\x00-\x1f\\]/.test(link)
  ) {
    fail(400, '请输入 HTTP 或 HTTPS 购买链接。');
  }
  return link;
}

function holePosition(value) {
  object(value, '孔位标注');
  const meshIndex = integer(value.meshIndex, '网格编号', 0);
  const faceIndex = integer(value.faceIndex, '面编号', 0);
  const point = value.point;
  if (!Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite)) {
    fail(400, '孔位标注须包含三个有效坐标。');
  }
  return { meshIndex, faceIndex, point };
}

function plainHoleAnnotations(values = [], threads) {
  if (!Array.isArray(values) || values.length + threads.length > 200) {
    fail(400, '每个零件最多可保存 200 处孔位标注。');
  }
  const key = (face) => `${face.meshIndex}/${face.faceIndex}`;
  const occupied = new Set(threads.map(key));
  return values.map((value) => {
    const face = holePosition(value);
    if (occupied.has(key(face))) fail(400, '同一孔面只能保存一种加工要求。');
    occupied.add(key(face));
    return face;
  });
}

function threadAnnotations(values = []) {
  if (!Array.isArray(values) || values.length > 200) fail(400, '每个零件最多可标注 200 个螺纹孔。');
  return values.map((value) => {
    const face = holePosition(value);
    const thread = text(value.thread, '螺纹规格', 64, true);
    if (value.depthMode !== undefined) {
      if (value.depthMode !== 'supplier' || value.through != null || value.depthMm != null) {
        fail(400, '供应商识别深度的攻丝要求只能指定螺纹规格。');
      }
      return { ...face, thread, depthMode: 'supplier' };
    }
    const { through } = value;
    if (typeof through !== 'boolean') fail(400, '请选择是否为通孔。');
    const depthMm = value.depthMm ?? null;
    if (!(through && depthMm === null) && (!Number.isFinite(depthMm) || depthMm < 0 || (!through && depthMm === 0))) {
      fail(400, '请填写有效的螺纹深度（毫米）。');
    }
    return { ...face, thread, depthMm, through };
  });
}

function cleanQuanzhouDfmMeta(value) {
  object(value, '铨洲 6.8 DFM 检测结果');
  const status = text(value.status, 'DFM 状态', 16, true);
  if (!['pass', 'warn', 'fail'].includes(status)) fail(400, 'DFM 状态无效。');
  const failCount = integer(Number(value.failCount ?? 0), 'DFM 不符合项数', 0, 50);
  const warnCount = integer(Number(value.warnCount ?? 0), 'DFM 提醒项数', 0, 50);
  const passCount = integer(Number(value.passCount ?? 0), 'DFM 通过项数', 0, 50);
  const summary = text(value.summary ?? '', 'DFM 摘要', 240);
  const dims = text(value.dims ?? '', 'DFM 尺寸', 80);
  const checkedAt = text(value.checkedAt ?? '', 'DFM 检测时间', 40);
  const rawIssues = Array.isArray(value.issues) ? value.issues : [];
  if (rawIssues.length > 16) fail(400, 'DFM 异常条目过多。');
  const issues = rawIssues.map((entry) => {
    object(entry, 'DFM 异常项');
    const st = text(entry.status, 'DFM 项状态', 16, true);
    if (!['fail', 'warn'].includes(st)) fail(400, 'DFM 项状态无效。');
    return {
      id: text(entry.id ?? '', 'DFM 规则编号', 40),
      name: text(entry.name ?? '', 'DFM 规则名称', 60, true),
      status: st,
      actual: text(entry.actual ?? '', 'DFM 实测值', 80),
      limit: text(entry.limit ?? '', 'DFM 规则限值', 80),
      detail: text(entry.detail ?? '', 'DFM 说明', 240),
    };
  });
  return { status, failCount, warnCount, passCount, summary, dims, checkedAt, issues };
}

function cleanMeta(value) {
  if (value == null || value === '') return {};
  object(value, '专业参数');
  const out = {};
  const entries = Object.entries(value);
  if (entries.length > 32) fail(400, '专业参数字段过多。');
  for (const [k, v] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k)) fail(400, '专业参数键名无效。');
    if (v == null || v === '') continue;
    if (k === 'quanzhouDfm') {
      out[k] = cleanQuanzhouDfmMeta(v);
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else {
      out[k] = text(String(v), '专业参数', 300);
    }
  }
  return out;
}

export function retainedRequestFiles(requestId) {
  const ids = new Set();
  if (!requestId) return ids;
  for (const row of db
    .prepare('SELECT file_id,drawing_file_id,archive_file_id FROM pc_items WHERE request_id=?')
    .all(requestId)) {
    if (row.file_id) ids.add(row.file_id);
    if (row.drawing_file_id) ids.add(row.drawing_file_id);
    if (row.archive_file_id) ids.add(row.archive_file_id);
  }
  for (const row of db
    .prepare('SELECT im.file_id FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id WHERE i.request_id=?')
    .all(requestId)) {
    ids.add(row.file_id);
  }
  for (const row of db.prepare('SELECT file_id FROM pc_request_images WHERE request_id=?').all(requestId)) {
    ids.add(row.file_id);
  }
  for (const row of db.prepare('SELECT file_id FROM pc_request_invoices WHERE request_id=?').all(requestId)) {
    ids.add(row.file_id);
  }
  return ids;
}

function attachment(value, actor, applicantId, retained, extensions, required, excludeDraftId = '') {
  const id = text(value, '附件 ID', 64, required);
  if (!id) return null;
  const file = db.prepare('SELECT owner_id,name,mime_type AS mimeType FROM pc_files WHERE id=?').get(id);
  if (!file || (file.owner_id !== actor.id && !isFullSiteAdmin(actor) && !retained.has(id))) {
    fail(404, '找不到可用于本申请的附件。');
  }
  const isImageSlot = extensions === imageExtensions;
  if (isImageSlot) {
    if (!imageMimes.has(file.mimeType) || !imageExtensions.includes(extname(file.name).toLowerCase())) {
      fail(400, '参考图片仅支持已校验的 PNG、JPG、WebP 或 GIF 图片附件。');
    }
  } else if (file.mimeType || !extensions.includes(extname(file.name).toLowerCase())) {
    fail(400, '请将 STEP 模型、DWG 图纸和 Gerber 压缩包放入对应的附件栏。');
  }
  const otherDraft =
    db
      .prepare(`SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id
        WHERE (i.file_id=? OR i.drawing_file_id=? OR i.archive_file_id=?) AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`)
      .get(id, id, id, excludeDraftId, applicantId) ||
    db
      .prepare(`SELECT 1 FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id JOIN pc_requests r ON r.id=i.request_id
        WHERE im.file_id=? AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`)
      .get(id, excludeDraftId, applicantId) ||
    db
      .prepare(`SELECT 1 FROM pc_request_images ri JOIN pc_requests r ON r.id=ri.request_id
        WHERE ri.file_id=? AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`)
      .get(id, excludeDraftId, applicantId);
  if (otherDraft) fail(409, '此附件已用于其他申请人的草稿。');
  return id;
}

function imageAttachments(values, actor, applicantId, retained, maxCount, label, excludeDraftId = '') {
  if (values == null) return [];
  if (!Array.isArray(values)) fail(400, `${label}须为数组。`);
  if (values.length > maxCount * 5) fail(400, `${label}最多上传 ${maxCount} 张。`);
  const uniqueRaw = [];
  const seen = new Set();
  for (const raw of values) {
    const id = text(raw, '附件 ID', 64, true);
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueRaw.push(id);
    if (uniqueRaw.length > maxCount) fail(400, `${label}最多上传 ${maxCount} 张。`);
  }
  return uniqueRaw.map((id) =>
    attachment(id, actor, applicantId, retained, imageExtensions, true, excludeDraftId),
  );
}

export function replaceRequestImages(requestId, values, actor, applicantId, retained, excludeDraftId = '') {
  const imageIds = imageAttachments(
    values,
    actor,
    applicantId,
    retained,
    maxImagesPerRequest,
    '采购单附图',
    excludeDraftId,
  );
  db.prepare('DELETE FROM pc_request_images WHERE request_id=?').run(requestId);
  const insert = db.prepare('INSERT INTO pc_request_images(request_id,file_id,ordinal) VALUES(?,?,?)');
  imageIds.forEach((fid, idx) => insert.run(requestId, fid, idx));
}

export function clearNonReturnedQuoteLines(requestId) {
  const affectedBatches = db
    .prepare(`SELECT DISTINCT batch_id FROM pc_quote_lines
      WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`)
    .all(requestId)
    .map((r) => r.batch_id);
  db.prepare(`DELETE FROM pc_quote_lines
    WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`).run(requestId);
  for (const batchId of affectedBatches) {
    if (!db.prepare('SELECT 1 FROM pc_quote_lines WHERE batch_id=? LIMIT 1').get(batchId)) {
      db.prepare('DELETE FROM pc_quotes WHERE id=?').run(batchId);
    }
  }
}

export function replaceItems(
  requestId,
  values,
  actor,
  applicantId,
  extraRetained = null,
  excludeDraftId = '',
) {
  const returnedRows = db
    .prepare(`SELECT i.id, i.ordinal FROM pc_items i
      WHERE i.request_id=? AND (EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') OR EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id))
      ORDER BY i.ordinal`)
    .all(requestId);
  const returnedIds = new Set(returnedRows.map((row) => row.id));
  const activeValues = Array.isArray(values)
    ? values.filter((v) => !v?.id || !returnedIds.has(v.id))
    : values;
  if (!Array.isArray(activeValues) || !activeValues.length) fail(400, '请至少提供一个采购明细。');
  if (activeValues.length + returnedRows.length > importItemLimit) {
    fail(400, '每张申请最多 1000 个明细，请分批提交。');
  }
  const previousRows = db.prepare('SELECT id,note FROM pc_items WHERE request_id=?').all(requestId);
  const previousIds = new Set(previousRows.map((row) => row.id));
  const prevItemNotes = new Map(previousRows.map((row) => [row.id, row.note || '']));
  const prevItemImages = loadItemImagesMap([...previousIds]);
  const claimed = new Set(returnedIds);
  const retained = retainedRequestFiles(requestId);
  if (extraRetained) {
    for (const fid of extraRetained) retained.add(fid);
  }
  const insert = db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,
    url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertItemImage = db.prepare('INSERT INTO pc_item_images(item_id,file_id,ordinal) VALUES(?,?,?)');
  clearNonReturnedQuoteLines(requestId);
  db.prepare(
    "DELETE FROM pc_items WHERE request_id=? AND id NOT IN (SELECT item_id FROM pc_quote_lines WHERE state='returned' UNION SELECT item_id FROM pc_item_returns)",
  ).run(requestId);
  const ordinalOffset = returnedRows.length ? Math.max(...returnedRows.map((r) => r.ordinal)) + 1 : 0;
  let total = 0;
  for (const [index, input] of activeValues.entries()) {
    object(input, '采购明细');
    const kind = input.kind ?? 'standard';
    if (!['standard', 'machining'].includes(kind)) fail(400, '未知的采购明细类型。');
    const discipline = text(input.discipline, '采购专业', 32);
    if (discipline && !disciplineIds.includes(discipline)) fail(400, '未知的采购专业。');
    const vendor = text(input.vendor, '厂商或渠道', 200);
    const meta = cleanMeta(input.meta);
    const name = text(input.name, '品名', 200, true);
    // Machining specs can also carry a surface treatment and a note for each annotated face.
    const spec = text(input.spec, '规格', kind === 'machining' ? 48 * 1024 : 2000);
    const itemNote = Object.hasOwn(input, 'note')
      ? text(input.note, '单件备注', 1000)
      : previousIds.has(input.id)
        ? prevItemNotes.get(input.id) || ''
        : '';
    const quantity = integer(input.quantity, '数量', 1, maxQuantity);
    const unit = text(input.unit, '单位', 32) || '件';
    const price = integer(input.unitPriceCents ?? 0, '单价（分）', 0);
    total += price * quantity;
    if (!Number.isSafeInteger(total)) fail(400, '采购金额超出精确计价范围。');
    const url = purchaseUrl(input.url);
    const material = text(input.material, '材料', 200);
    const process = text(input.process, '工艺', 500);
    if (input.category != null && !knownCategory(input.category)) fail(400, '未知的采购类别。');
    const category = itemCategory({ kind, process, category: input.category });
    const model = attachment(input.fileId, actor, applicantId, retained, ['.step', '.stp'], false, excludeDraftId);
    const drawing = attachment(input.drawingFileId, actor, applicantId, retained, ['.dwg'], false, excludeDraftId);
    const archiveFile = attachment(input.archiveFileId, actor, applicantId, retained, ['.zip'], false, excludeDraftId);
    const itemId = previousIds.has(input.id) ? input.id : randomUUID();
    const rawItemImageIds = Object.hasOwn(input, 'imageFileIds')
      ? input.imageFileIds
      : previousIds.has(input.id)
        ? (prevItemImages.get(input.id) || []).map((img) => img.id)
        : [];
    const itemImageIds = imageAttachments(
      rawItemImageIds,
      actor,
      applicantId,
      retained,
      maxImagesPerItem,
      '物料参考图片',
      excludeDraftId,
    );
    if (kind === 'machining' && !model && !drawing) fail(400, '加工件至少需要 STEP 模型或 DWG 图纸。');
    const threads = threadAnnotations(input.threads);
    const plainHoles = plainHoleAnnotations(input.plainHoles, threads);
    if ((threads.length || plainHoles.length) && (kind !== 'machining' || !model)) {
      fail(400, '请在加工件的 STEP 模型上标注孔位。');
    }
    if (threads.length && !supportsTapping(category)) {
      fail(400, `只有 CNC 件才能攻丝，${category}不可标注攻丝孔位。`);
    }
    if (claimed.has(itemId)) fail(400, '申请内的明细编号重复。');
    claimed.add(itemId);
    insert.run(
      itemId,
      requestId,
      ordinalOffset + index,
      kind,
      name,
      spec,
      quantity,
      unit,
      price,
      url,
      material,
      process,
      model,
      drawing,
      JSON.stringify(threads),
      category,
      JSON.stringify(plainHoles),
      discipline,
      vendor,
      archiveFile,
      JSON.stringify(meta),
      itemNote,
    );
    itemImageIds.forEach((fid, imgIdx) => insertItemImage.run(itemId, fid, imgIdx));
  }
}

export const fileReferencedSql = `SELECT 1 WHERE
  EXISTS (SELECT 1 FROM pc_items WHERE file_id=$id OR drawing_file_id=$id OR archive_file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_item_images WHERE file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_request_images WHERE file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_request_invoices WHERE file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_revision_history WHERE file_id=$id OR drawing_file_id=$id)`;

async function unlinkIfExists(targetPath) {
  try {
    await unlink(targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    return false;
  }
}

export async function flushPendingFileDeletes(extraIds = []) {
  const rows = db.prepare('SELECT file_id AS id FROM pc_pending_file_deletes').all();
  const ids = [...new Set([...rows.map((r) => r.id), ...extraIds].filter(Boolean))];
  if (!ids.length) return 0;
  let cleaned = 0;
  const clearPending = db.prepare('DELETE FROM pc_pending_file_deletes WHERE file_id=?');
  for (const fid of ids) {
    const [mainOk, thumbOk] = await Promise.all([
      unlinkIfExists(join(fileDirectory, fid)),
      unlinkIfExists(join(thumbDirectory, `${fid}.png`)),
    ]);
    if (mainOk && thumbOk) {
      clearPending.run(fid);
      cleaned++;
    }
  }
  return cleaned;
}

export function isValidPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngMagic)) return false;
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > bytes.length) return false;
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = bytes.readUInt32BE(dataStart);
      const height = bytes.readUInt32BE(dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      const validDepths = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      }[colorType];
      if (!validDepths || !validDepths.includes(bitDepth) || compression !== 0 || filter !== 0 || interlace > 1) {
        return false;
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      if (length > 0) sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) return false;
      sawIend = true;
      break;
    }
    offset += 12 + length;
  }
  return sawIhdr && sawIdat && sawIend;
}

export function isValidJpeg(bytes) {
  if (bytes.length < 20 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return false;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) return false;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 8) return false;
      const precision = bytes[offset + 2];
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      const comps = bytes[offset + 7];
      if (
        ![8, 12, 16].includes(precision) ||
        !width ||
        !height ||
        width > maxImageDimension ||
        height > maxImageDimension ||
        comps < 1 ||
        comps > 4
      ) {
        return false;
      }
      sawSof = true;
    }
    offset += segLen;
    if (marker === 0xda) {
      sawSos = true;
      const scanStart = offset;
      let foundMarker = false;
      while (offset + 1 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        if (next >= bytes.length) return false;
        const m = bytes[next];
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          offset = next + 1;
          continue;
        }
        foundMarker = true;
        break;
      }
      if (!foundMarker || offset <= scanStart) return false;
    }
  }
  return sawSof && sawSos && sawEoi;
}

export function isValidWebp(bytes) {
  if (bytes.length < 20) return false;
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return false;
  }
  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 > bytes.length) return false;
  const limit = riffSize + 8;
  let offset = 12;
  let sawValidImage = false;
  let sawVp8x = false;
  while (offset + 8 <= limit) {
    const fourcc = bytes.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const padded = chunkSize + (chunkSize & 1);
    if (dataStart + chunkSize > limit) return false;
    if (fourcc === 'VP8 ') {
      if (chunkSize < 10) return false;
      const frameTag = bytes[dataStart] | (bytes[dataStart + 1] << 8) | (bytes[dataStart + 2] << 16);
      if ((frameTag & 1) !== 0) return false;
      if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) {
        return false;
      }
      const width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawValidImage = true;
    } else if (fourcc === 'VP8L') {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return false;
      const bits = bytes.readUInt32LE(dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawValidImage = true;
    } else if (fourcc === 'VP8X') {
      if (chunkSize !== 10) return false;
      const width = (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16)) + 1;
      const height = (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16)) + 1;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawVp8x = true;
    } else if (fourcc === 'ANMF' && sawVp8x) {
      if (chunkSize < 24) return false;
      sawValidImage = true;
    }
    offset = dataStart + padded;
  }
  return sawValidImage;
}

export function isValidGif(bytes) {
  if (bytes.length < 20) return false;
  const head = bytes.subarray(0, 6).toString('ascii');
  if (head !== 'GIF87a' && head !== 'GIF89a') return false;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
  const packed = bytes[10];
  let offset = 13;
  if (packed & 0x80) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (offset >= bytes.length) return false;
  let sawImage = false;
  let sawTrailer = false;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (block === 0x21) {
      if (offset >= bytes.length) return false;
      offset++; // extension label
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        offset += subLen;
        if (offset > bytes.length) return false;
      }
    } else if (block === 0x2c) {
      if (offset + 9 > bytes.length) return false;
      const imgW = bytes.readUInt16LE(offset + 4);
      const imgH = bytes.readUInt16LE(offset + 6);
      const imgPacked = bytes[offset + 8];
      if (!imgW || !imgH || imgW > maxImageDimension || imgH > maxImageDimension) return false;
      offset += 9;
      if (imgPacked & 0x80) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (offset >= bytes.length) return false;
      const minCodeSize = bytes[offset++];
      if (minCodeSize < 2 || minCodeSize > 12) return false;
      let sawData = false;
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        sawData = true;
        offset += subLen;
        if (offset > bytes.length) return false;
      }
      if (!sawData) return false;
      sawImage = true;
    } else {
      return false;
    }
  }
  return sawImage && sawTrailer;
}

export function detectImageFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20) return null;
  if (isValidPng(bytes)) return { mime: 'image/png', ext: '.png', exts: ['.png'] };
  if (isValidJpeg(bytes)) return { mime: 'image/jpeg', ext: '.jpg', exts: ['.jpg', '.jpeg'] };
  if (isValidWebp(bytes)) return { mime: 'image/webp', ext: '.webp', exts: ['.webp'] };
  if (isValidGif(bytes)) return { mime: 'image/gif', ext: '.gif', exts: ['.gif'] };
  return null;
}

export function detectInvoiceFormat(bytes, ext) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 5) return null;
  if (ext === '.pdf') {
    if (bytes.length < 16) return null;
    const headSlice = bytes.subarray(0, Math.min(bytes.length, 1024));
    if (headSlice.indexOf(pdfMagic) < 0) return null;
    return { mime: 'application/pdf', ext: '.pdf', exts: ['.pdf'] };
  }
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    const detected = detectImageFormat(bytes);
    if (!detected || !invoiceImageMimes.has(detected.mime)) return null;
    return detected;
  }
  if (ext === '.ofd') {
    let entries = 0;
    let expanded = 0;
    let realFiles = 0;
    let unpacked;
    try {
      unpacked = unzipSync(bytes, {
        filter(info) {
          const rel = String(info.name || '').replaceAll('\\', '/');
          if (!rel || rel.startsWith('/') || rel.includes(':') || rel.split('/').some((seg) => seg === '..')) {
            fail(400, 'OFD 发票压缩包内包含不安全的文件路径。');
          }
          if (
            ++entries > 500 ||
            (expanded += info.originalSize || 0) > 128 * 1024 * 1024 ||
            (info.originalSize || 0) > 32 * 1024 * 1024
          ) {
            fail(413, 'OFD 发票文件超出安全解压限制。');
          }
          return !rel.endsWith('/');
        },
      });
    } catch (error) {
      if (error?.status) throw error;
      return null;
    }
    for (const [entryName, data] of Object.entries(unpacked)) {
      if (!entryName.endsWith('/') && data.byteLength > 0) realFiles++;
    }
    if (!realFiles) return null;
    return { mime: 'application/ofd', ext: '.ofd', exts: ['.ofd'] };
  }
  if (ext === '.xml') {
    if (bytes.includes(0x00)) return null;
    const rawText = bytes.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (rawText.length < 5 || !rawText.startsWith('<') || !rawText.endsWith('>')) return null;
    return { mime: 'application/xml', ext: '.xml', exts: ['.xml'] };
  }
  return null;
}

function fileName(value, kind = '') {
  const name = text(value, '附件名', 255, true);
  if (/[\/\\:\x00-\x1f\x7f]/.test(name)) fail(400, '附件文件名包含无效字符。');
  const ext = extname(name).toLowerCase();
  if (kind === 'gerber') {
    if (ext !== '.zip') fail(400, 'PCB 制板文件请上传 .zip 格式的 Gerber 压缩包。');
    return name;
  }
  if (kind === 'image') {
    if (!imageExtensions.includes(ext)) fail(400, '参考图片仅支持 PNG、JPG、WebP 或 GIF 格式。');
    return name;
  }
  if (kind === 'invoice') {
    if (!invoiceExtensions.includes(ext)) {
      fail(400, '公账发票仅支持 PDF、PNG、JPG、WebP、OFD 或 XML 格式。');
    }
    return name;
  }
  if (!['.step', '.stp', '.dwg'].includes(ext)) {
    fail(400, '请提供 STEP、STP 或 DWG 文件的原始文件名。');
  }
  return name;
}

export async function upload(req, params, owner) {
  const kind = params.get('kind') || '';
  if (kind && kind !== 'gerber' && kind !== 'image' && kind !== 'invoice') fail(400, '未知的附件用途。');
  let name = fileName(params.get('name'), kind);
  const limit = kind === 'image' ? imageLimit : kind === 'invoice' ? invoiceLimit : fileLimit;
  const limitMsg =
    kind === 'image'
      ? '每张参考图片上限为 16 MiB。'
      : kind === 'invoice'
        ? '单份发票文件上限为 32 MiB。'
        : '附件大小上限为 64 MiB。';
  if (Number(req.headers['content-length']) > limit) fail(413, limitMsg);
  if (/^(application\/json|multipart\/form-data)\b/i.test(req.headers['content-type'] || '')) {
    fail(415, '请直接发送文件字节。');
  }
  const id = randomUUID();
  const path = join(fileDirectory, id);
  await mkdir(fileDirectory, { recursive: true });
  const handle = await open(path, 'wx', 0o600);
  const digest = createHash('sha256');
  let size = 0;
  async function* chunks() {
    // Keep the connection available for the 413 response when a chunked upload crosses the limit.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) fail(413, limitMsg);
      digest.update(chunk);
      yield chunk;
    }
    if (size === 0) fail(400, '文件为空。');
  }
  try {
    try {
      await handle.writeFile(chunks());
      await handle.sync();
    } finally {
      await handle.close();
    }
    let mimeType = '';
    if (kind === 'gerber') {
      let entries = 0;
      let expanded = 0;
      let realFiles = 0;
      let unpacked;
      try {
        unpacked = unzipSync(await readFile(path), {
          filter(info) {
            const rel = String(info.name || '').replaceAll('\\', '/');
            if (!rel || rel.startsWith('/') || rel.includes(':') || rel.split('/').some((seg) => seg === '..')) {
              fail(400, 'Gerber 压缩包内包含不安全的文件路径。');
            }
            if (
              ++entries > 500 ||
              (expanded += info.originalSize || 0) > 256 * 1024 * 1024 ||
              (info.originalSize || 0) > 64 * 1024 * 1024
            ) {
              fail(413, 'Gerber 压缩包最多 500 个文件，解压后总大小不超过 256 MiB。');
            }
            return !rel.endsWith('/');
          },
        });
      } catch (error) {
        if (error.status) throw error;
        fail(400, '无法读取 Gerber 压缩包，请上传有效的未加密 .zip 文件。');
      }
      for (const [entryName, data] of Object.entries(unpacked)) {
        if (!entryName.endsWith('/') && data.byteLength > 0) realFiles++;
      }
      if (!realFiles) fail(400, 'Gerber 压缩包内没有有效的制板文件。');
    } else if (kind === 'image') {
      const detected = detectImageFormat(await readFile(path));
      if (!detected) fail(400, '无法识别图片内容，请上传有效的 PNG、JPG、WebP 或 GIF 图片。');
      mimeType = detected.mime;
      const curExt = extname(name).toLowerCase();
      if (!detected.exts.includes(curExt)) {
        const baseName = name.slice(0, Math.max(1, name.length - curExt.length)).slice(0, 255 - detected.ext.length);
        name = baseName + detected.ext;
      }
    } else if (kind === 'invoice') {
      const curExt = extname(name).toLowerCase();
      const detected = detectInvoiceFormat(await readFile(path), curExt);
      if (!detected) {
        fail(400, '无法识别发票文件内容，请上传有效的 PDF、PNG、JPG、WebP、OFD 或 XML 电子发票。');
      }
      mimeType = detected.mime;
      if (!detected.exts.includes(curExt)) {
        const baseName = name.slice(0, Math.max(1, name.length - curExt.length)).slice(0, 255 - detected.ext.length);
        name = baseName + detected.ext;
      }
    }
    // Registration follows a complete write and a second credential check on long uploads.
    if (account(req).id !== owner.id) fail(403, '上传账号已变更。');
    const sha256 = digest.digest('hex');
    db.prepare('INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at,mime_type) VALUES(?,?,?,?,?,?,?)').run(
      id,
      owner.id,
      name,
      size,
      sha256,
      now(),
      mimeType,
    );
    return {
      file: {
        id,
        name,
        size,
        sha256,
        ...(mimeType ? { mimeType } : {}),
        url: `/api/procurement/files/${id}`,
      },
    };
  } catch (error) {
    req.resume();
    await unlink(path).catch(() => {});
    throw error;
  }
}

export function authorizeFile(user, id) {
  const file = db
    .prepare('SELECT owner_id,name,size,has_thumb AS hasThumb,mime_type AS mimeType FROM pc_files WHERE id=?')
    .get(id);
  if (!file) fail(404, '找不到可访问的附件。');
  if (!isFullSiteAdmin(user) && file.owner_id !== user.id) {
    const args = { ...scope(user), $id: id };
    const allowed =
      db
        .prepare(`SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id
          WHERE (i.file_id=$id OR i.drawing_file_id=$id OR i.archive_file_id=$id) AND ${visibleScope} LIMIT 1`)
        .get(args) ||
      db
        .prepare(`SELECT 1 FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id JOIN pc_requests r ON r.id=i.request_id
          WHERE im.file_id=$id AND ${visibleScope} LIMIT 1`)
        .get(args) ||
      db
        .prepare(`SELECT 1 FROM pc_request_images ri JOIN pc_requests r ON r.id=ri.request_id
          WHERE ri.file_id=$id AND ${visibleScope} LIMIT 1`)
        .get(args) ||
      db
        .prepare(`SELECT 1 FROM pc_request_invoices inv JOIN pc_requests r ON r.id=inv.request_id
          WHERE inv.file_id=$id AND ${visibleScope} LIMIT 1`)
        .get(args);
    const history =
      !allowed &&
      db
        .prepare(`SELECT 1 FROM pc_revision_history h JOIN pc_requests r ON r.id=h.request_id
          WHERE (h.file_id=$id OR h.drawing_file_id=$id) AND ${visibleScope} LIMIT 1`)
        .get(args);
    if (!allowed && !history) fail(404, '找不到可访问的附件。');
  }
  return file;
}

export async function download(user, res, id, params) {
  const file = authorizeFile(user, id);
  let handle;
  try {
    handle = await open(join(fileDirectory, id), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '存储中找不到该附件。');
    throw error;
  }
  try {
    const name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    const isSafeInline = imageMimes.has(file.mimeType) || file.mimeType === 'application/pdf';
    const forceDownload = params?.get('download') === '1';
    const contentType = isSafeInline ? file.mimeType : 'application/octet-stream';
    const disposition = isSafeInline && !forceDownload ? 'inline' : 'attachment';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': file.size,
      'Content-Disposition': `${disposition}; filename*=UTF-8''${name}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

export async function serveThumb(user, res, id) {
  const file = authorizeFile(user, id);
  if (!/\.(step|stp)$/i.test(file.name)) fail(404, '尚未生成零件缩略图。');
  let handle;
  try {
    handle = await open(join(thumbDirectory, id + '.png'), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '尚未生成零件缩略图。');
    throw error;
  }
  try {
    const info = await handle.stat();
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

export async function saveThumb(req, params, user, id) {
  requireOrigin(req);
  const file = authorizeFile(user, id);
  if (!/\.(step|stp)$/i.test(file.name)) fail(400, '仅 STEP/STP 模型支持三维缩略图缓存。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > thumbLimit) fail(413, '缩略图大小超出限制。');
    chunks.push(chunk);
  }
  if (file.hasThumb) return { ok: true };
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 32 || !bytes.subarray(0, 8).equals(pngMagic) || !bytes.includes(Buffer.from('IEND'))) {
    fail(400, '请上传有效的 PNG 缩略图。');
  }
  await mkdir(thumbDirectory, { recursive: true });
  const finalPath = join(thumbDirectory, `${id}.png`);
  try {
    const handle = await open(finalPath, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === 'EEXIST') return { ok: true };
    await unlink(finalPath).catch(() => {});
    throw error;
  }
  const rawDims = String(params.get('dims') || '').trim();
  let validDims = '';
  if (rawDims) {
    const nums = rawDims.split(',').map(Number);
    if (nums.length === 3 && nums.every((n) => Number.isFinite(n) && n > 0 && n < 100000)) {
      validDims = nums.map((n) => n.toFixed(2)).join(',');
    }
  }
  const thumbRes = db
    .prepare("UPDATE pc_files SET has_thumb=1, dimensions=CASE WHEN dimensions='' THEN ? ELSE dimensions END WHERE id=?")
    .run(validDims, id);
  if (!thumbRes.changes) {
    await unlink(finalPath).catch(() => {});
  }
  return { ok: true };
}

export async function importTable(req, params, owner) {
  requireOrigin(req);
  let parsed;
  if (params.get('format') === 'paste') {
    const input = object(await body(req, 4 * 1024 * 1024), '表格');
    parsed = await parseProcurementImport(
      Buffer.from(text(input.text, '表格', 4 * 1024 * 1024, true)),
      'table.tsv',
      true,
    );
  } else {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > importLimit) fail(413, '整包大小上限为 128 MiB。');
      chunks.push(chunk);
    }
    if (!size) fail(400, '导入文件为空。');
    parsed = await parseProcurementImport(Buffer.concat(chunks), text(params.get('name'), '文件名', 500, true));
  }
  const stored = [];
  const memo = new Map();
  async function save(file) {
    if (!file) return null;
    if (memo.has(file)) return memo.get(file);
    const id = randomUUID();
    const name = fileName(posix.basename(file.name));
    const path = join(fileDirectory, id);
    await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 });
    stored.push({
      id,
      name,
      path,
      size: file.bytes.length,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
    });
    memo.set(file, id);
    return id;
  }
  try {
    await mkdir(fileDirectory, { recursive: true });
    for (const item of parsed.items) {
      const pair = item._pair;
      if (pair) {
        item.fileId = await save(pair.model);
        item.drawingFileId = await save(pair.drawing);
        item._stepName = pair.model ? posix.basename(pair.model.name) : '';
        item._drawingName = pair.drawing ? posix.basename(pair.drawing.name) : '';
      }
      delete item._pair;
    }
    if (account(req).id !== owner.id) fail(403, '导入账号已变更。');
    transaction(() => {
      const insert = db.prepare('INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at) VALUES(?,?,?,?,?,?)');
      for (const file of stored) insert.run(file.id, owner.id, file.name, file.size, file.sha256, now());
    });
    return {
      items: parsed.items,
      warnings: parsed.warnings,
      sourceName: params.get('name') || '粘贴表格',
      attachmentCount: stored.length,
    };
  } catch (error) {
    await Promise.allSettled(stored.map((file) => unlink(file.path)));
    throw error;
  }
}

function csvValue(value) {
  let out = String(value ?? '');
  if (/^[=+@-]/.test(out)) out = "'" + out;
  return '"' + out.replaceAll('"', '""') + '"';
}

export async function sendZip(res, zip, filename) {
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition('attachment', filename, 'procurement.zip'),
    'Cache-Control': 'private, no-store',
  });
  zip.outputStream.on('error', () => {});
  zip.on('error', (error) => zip.outputStream.destroy(error));
  const abort = () => zip.outputStream.destroy();
  res.once('close', abort);
  try {
    zip.end();
    await pipeline(zip.outputStream, res);
  } finally {
    res.off('close', abort);
    abort();
  }
}

export async function exportItems(req, res, user) {
  requireOrigin(req);
  const input = object(await body(req), '导出');
  if (!Array.isArray(input.itemIds) || !input.itemIds.length || input.itemIds.length > 1000) {
    fail(400, '请选择 1～1000 个明细导出。');
  }
  const ids = [...new Set(input.itemIds.map((id) => text(id, '明细 ID', 64, true)))];
  const bindings = scope(user);
  ids.forEach((id, index) => {
    bindings['$item' + index] = id;
  });
  const rows = db
    .prepare(
      `SELECT i.*,(${activeLine}) AS isActive,r.title,r.notes AS requestNotes,r.request_kind AS requestKind,r.procurement_channel AS procurementChannel,r.cnc_channel AS cncChannel,r.state AS requestState,r.created_at,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,sr.actor_name AS receivedBy,sr.created_at AS receivedAt,sr.location AS stockLocation ` +
        summaryFrom +
        ' JOIN pc_items i ON i.request_id=r.id LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id WHERE ' +
        visible +
        ' AND i.id IN (' +
        ids.map((_, i) => '$item' + i).join(',') +
        ') ORDER BY r.created_at DESC,r.rowid,i.ordinal',
    )
    .all(bindings);
  if (rows.length !== ids.length) fail(404, '部分明细不存在或无权导出，请刷新列表。');
  const uniqueReqIds = [...new Set(rows.map((r) => r.request_id))];
  const itemImagesMap = loadItemImagesMap(rows.map((r) => r.id));
  const reqImagesMap = loadRequestImagesMap(uniqueReqIds);
  const reqInvoicesMap = loadRequestInvoicesMap(uniqueReqIds);
  const inboundAt = (value) =>
    value && Number.isFinite(Date.parse(value))
      ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
      : '';
  const channelText = (row) =>
    row.requestKind === 'cnc'
      ? row.cncChannel === 'inhouse'
        ? 'CNC · 找李然加工（队内）'
        : row.cncChannel === 'quanzhou'
          ? 'CNC · 发铨洲（优先6.8活动）'
          : 'CNC 加工'
      : row.procurementChannel === 'public_account'
        ? '走公账'
        : row.procurementChannel === 'agency'
          ? '走公司代理'
          : '未区分';
  const invoiceText = (row) => {
    if (row.requestKind === 'cnc' || row.procurementChannel !== 'public_account') return '—';
    const invs = reqInvoicesMap.get(row.request_id) || [];
    if (invs.length) return `已传 ${invs.length} 份`;
    return invoiceStates.has(row.requestState) ? '待补发票' : '审批后上传';
  };
  const columns = [
    '日期',
    '提交人',
    '申请批次',
    '采购分支',
    '公账发票',
    '明细状态',
    '采购类别',
    '厂商/渠道',
    '物料名称',
    '规格',
    '单件备注',
    '数量',
    '单位',
    '预算单价（元）',
    '购买链接',
    '材料',
    '入库人',
    '入库时间',
    '库位',
    '申请说明',
  ];
  const csv =
    '\uFEFF' +
    [
      columns,
      ...rows.map((row) => [
        new Date(row.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
        row.applicantName,
        row.title,
        channelText(row),
        invoiceText(row),
        row.isActive ? '有效' : '已退回',
        itemCategory(row),
        row.vendor || '',
        row.name,
        row.spec,
        row.note || '',
        row.quantity,
        row.unit,
        (row.unit_price_cents / 100).toFixed(2),
        row.url,
        row.material,
        row.receivedBy || '',
        inboundAt(row.receivedAt),
        row.stockLocation || '',
        row.requestNotes || '',
      ]),
    ]
      .map((row) => row.map(csvValue).join(','))
      .join('\r\n');
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(csv, 'utf8'), 'BOM.csv');
  const segment = (value) =>
    String(value)
      .replace(/[\\/<>:"|?*\x00-\x1f]/g, '_')
      .replace(/^\.+$/, '_')
      .slice(0, 100) || '未命名';
  const segmentFile = (rawName) => {
    const sanitized = String(rawName || '')
      .replace(/[\\/<>:"|?*\x00-\x1f]/g, '_')
      .replace(/^\.+$/, '_');
    if (!sanitized) return '未命名';
    if (sanitized.length <= 100) return sanitized;
    const rawExt = extname(sanitized);
    const ext = rawExt.length <= 16 ? rawExt : '';
    const stem = sanitized.slice(0, sanitized.length - ext.length).slice(0, Math.max(1, 100 - ext.length));
    return (stem || '未命名') + ext;
  };
  const usedPaths = new Set(['bom.csv']);
  const uniqueZipPath = (dir, rawName) => {
    const clean = segmentFile(rawName);
    let candidate = `${dir}/${clean}`;
    if (!usedPaths.has(candidate.toLowerCase())) {
      usedPaths.add(candidate.toLowerCase());
      return candidate;
    }
    const ext = extname(clean);
    const stem = clean.slice(0, clean.length - ext.length);
    for (let n = 2; ; n++) {
      candidate = `${dir}/${stem}_${n}${ext}`;
      if (!usedPaths.has(candidate.toLowerCase())) {
        usedPaths.add(candidate.toLowerCase());
        return candidate;
      }
    }
  };
  const addedReqDirs = new Set();
  for (const row of rows) {
    const day = new Date(row.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const reqFolder = [day, segment(row.applicantName), segment(row.title) + '_' + row.request_id.slice(0, 8)].join('/');
    const folder = [
      reqFolder,
      segment(itemCategory(row)),
      String(row.ordinal + 1).padStart(3, '0') + '_' + segment(row.name),
    ].join('/');
    for (const id of [row.file_id, row.drawing_file_id, row.archive_file_id].filter(Boolean)) {
      const file = db.prepare('SELECT name FROM pc_files WHERE id=?').get(id);
      const diskPath = join(fileDirectory, id);
      if (file && existsSync(diskPath)) zip.addFile(diskPath, uniqueZipPath(folder, file.name));
    }
    for (const img of itemImagesMap.get(row.id) || []) {
      const diskPath = join(fileDirectory, img.id);
      if (existsSync(diskPath)) zip.addFile(diskPath, uniqueZipPath(folder, img.name));
    }
    if (!addedReqDirs.has(row.request_id)) {
      addedReqDirs.add(row.request_id);
      for (const img of reqImagesMap.get(row.request_id) || []) {
        const diskPath = join(fileDirectory, img.id);
        if (existsSync(diskPath)) zip.addFile(diskPath, uniqueZipPath(reqFolder + '/采购单附图', img.name));
      }
      for (const inv of reqInvoicesMap.get(row.request_id) || []) {
        const diskPath = join(fileDirectory, inv.fileId);
        if (existsSync(diskPath)) zip.addFile(diskPath, uniqueZipPath(reqFolder + '/公账发票', inv.fileName));
      }
    }
  }
  return sendZip(res, zip, 'gitpolar-procurement.zip');
}

export function quotePackage(res, batch) {
  const activeLines = batch.lines.filter(
    (line) => !['cancelled', 'returned'].includes(line.state) && !line.requestTrashedAt && !line.itemReturned,
  );
  if (!activeLines.length) fail(409, '该报价批次中已无有效的未撤销零件可打包。');
  const zip = new ZipFile();
  const table = [
    ['送报文件', '零件', '类别', '数量', '材料', '加工要求', '攻丝孔位与螺纹规格', '不攻丝孔位', '单件备注', '申请说明'],
  ];
  for (const row of activeLines) {
    const diskPath = join(fileDirectory, row.fileId);
    if (!existsSync(diskPath)) fail(409, `零件「${row.name}」的 STEP 文件缺失，请重新上传后再打包。`);
    zip.addFile(diskPath, 'STEP/' + row.deliveryName);
    table.push([
      row.deliveryName,
      row.name,
      row.process,
      row.quantity,
      row.material,
      row.spec,
      JSON.stringify(row.threads),
      JSON.stringify(row.plainHoles),
      row.note || '',
      row.requestNotes || '',
    ]);
  }
  zip.addBuffer(
    Buffer.from('\uFEFF' + table.map((row) => row.map(csvValue).join(',')).join('\r\n')),
    'BOM.csv',
  );
  return sendZip(res, zip, 'gitpolar-quanzhou-' + batch.id + '.zip');
}

export function bridgePackage(res, user) {
  if (!canQuote(user)) fail(403, '只有采购负责人可以下载报价助手。');
  const zip = new ZipFile();
  const origins = [origin, ...originAliases].map((url) => url.origin);
  zip.addBuffer(Buffer.from('globalThis.gitpolarQuoteOrigins = ' + JSON.stringify(origins) + ';'), 'origin.js');
  for (const name of ['manifest.json', 'bridge.js']) {
    zip.addFile(fileURLToPath(new URL('../../procurement/quanzhou-bridge/' + name, import.meta.url)), name);
  }
  return sendZip(res, zip, 'gitpolar-quanzhou-bridge.zip');
}
