/**
 * @file       media.mjs
 * @brief      开发问题截图上传（复用 core/upload.mjs 流式解析与魔数校验）、ETag 缓存读取、事务绑定与孤立草稿清理（Layer 1）。
 */

import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { devIssueFilesRoot } from '../config.mjs';
import {
  detectRasterImageFormat,
  parseMultipartUploadToFile,
  sharedUploadGate,
} from '../core/upload.mjs';
import { MAX_DEV_ISSUE_IMAGE_BYTES } from './schema.mjs';

const DRAFT_FILE_TTL_MS = 24 * 60 * 60 * 1000;
let lastOrphanSweepAt = 0;

function sanitizeImageFileName(rawName, fallbackExt) {
  const base = String(rawName || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]+/g, '_')
    .trim();
  if (!base) return `screenshot${fallbackExt}`;
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, '').slice(0, 120) || 'screenshot';
  return `${withoutExt}${fallbackExt}`;
}

export function formatFileRecord(row) {
  return {
    id: row.id,
    slot: row.slot || 'problem',
    name: row.originalName,
    mimeType: row.mimeType,
    sizeBytes: Number(row.sizeBytes || 0),
    url: `/api/dev-issues/images/${encodeURIComponent(row.id)}`,
    createdAt: row.createdAt,
  };
}

export async function sweepStaleDraftFiles() {
  const nowMs = Date.now();
  if (nowMs - lastOrphanSweepAt < 10 * 60 * 1000) return;
  lastOrphanSweepAt = nowMs;
  const cutoffIso = new Date(nowMs - DRAFT_FILE_TTL_MS).toISOString();
  const stale = db.prepare(`
    SELECT id, storage_name AS storageName
    FROM dev_issue_files
    WHERE issue_id IS NULL AND comment_id IS NULL AND created_at < ?
    LIMIT 64
  `).all(cutoffIso);
  if (!stale.length) return;
  const del = db.prepare('DELETE FROM dev_issue_files WHERE id=? AND issue_id IS NULL AND comment_id IS NULL');
  for (const row of stale) {
    const info = del.run(row.id);
    if (info.changes > 0 && row.storageName) {
      await rm(join(devIssueFilesRoot, row.storageName), { force: true }).catch(() => {});
    }
  }
}

/**
 * @brief      流式接收单张问题截图至 .tmp 目录，校验光栅图片文件头魔数后原子重命名落盘并登记草稿记录。
 */
export async function uploadDevIssueImage(req, user) {
  if (!user?.id) fail(401, '请先登录后再访问或记录开发问题。');
  if (user.agency) fail(403, '公司代理账号仅可访问采购工作区。');

  const tmpDir = join(devIssueFilesRoot, '.tmp');
  await mkdir(tmpDir, { recursive: true });
  const fileId = randomUUID().replace(/-/g, '');
  const tmpPath = join(tmpDir, `${fileId}.part`);

  const parsed = await parseMultipartUploadToFile(req, tmpPath, {
    maxFileBytes: MAX_DEV_ISSUE_IMAGE_BYTES,
    allowedFields: new Set(),
    fileFieldNames: new Set(['file', 'image']),
    headBytesLen: 32,
    maxParts: 12,
    maxBoundaryLen: 200,
    nonMultipartStatus: 400,
    nonMultipartMessage: '请使用 multipart/form-data 格式上传截图。',
    maxFileBytesMessage: '单张问题截图不能超过 20 MiB。',
    emptyFileMessage: '不能上传空的截图文件。',
    missingFileMessage: '未检测到有效的图片文件。',
    gate: sharedUploadGate,
  });

  let renamed = false;
  let finalPath = '';
  try {
    const sig = detectRasterImageFormat(parsed.headBytes, { allowBmp: true });
    if (!sig) {
      fail(400, '仅支持真实的 PNG、JPG、WebP、GIF 或 BMP 格式截图。');
    }

    const storageName = `${fileId}${sig.ext}`;
    finalPath = join(devIssueFilesRoot, storageName);
    const cleanName = sanitizeImageFileName(parsed.rawFileName, sig.ext);
    const at = now();

    await rename(tmpPath, finalPath);
    renamed = true;

    db.prepare(`
      INSERT INTO dev_issue_files(
        id, issue_id, comment_id, slot, sort_order,
        uploader_id, original_name, mime_type, size_bytes, sha256, storage_name, created_at
      ) VALUES(?, NULL, NULL, 'problem', 0, ?, ?, ?, ?, ?, ?, ?)
    `).run(fileId, user.id, cleanName, sig.mime, parsed.sizeBytes, parsed.sha256, storageName, at);

    void sweepStaleDraftFiles();

    return {
      image: formatFileRecord({
        id: fileId,
        slot: 'problem',
        originalName: cleanName,
        mimeType: sig.mime,
        sizeBytes: parsed.sizeBytes,
        createdAt: at,
      }),
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (renamed && finalPath) {
      await rm(finalPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

/**
 * @brief      读取并输出开发问题截图（带 SHA-256 ETag 304 协商、私有不可变缓存头与沙箱 CSP）。
 */
export async function serveDevIssueImage(req, res, fileId) {
  if (!/^[a-f0-9]{32}$/.test(fileId)) fail(404, '找不到该问题截图。');
  const row = db.prepare(`
    SELECT id, original_name AS originalName, mime_type AS mimeType,
           size_bytes AS sizeBytes, sha256, storage_name AS storageName
    FROM dev_issue_files
    WHERE id = ?
  `).get(fileId);
  if (!row) fail(404, '找不到该问题截图。');

  const etag = `"${row.sha256 || row.id}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': 'private, max-age=86400, immutable',
    }).end();
    return;
  }

  const diskPath = join(devIssueFilesRoot, row.storageName);
  let info;
  try {
    info = await stat(diskPath);
  } catch {
    fail(404, '该截图文件在存储卷中不存在。');
  }

  const encodedName = encodeURIComponent(row.originalName || 'screenshot.png');
  res.writeHead(200, {
    'Content-Type': row.mimeType || 'image/png',
    'Content-Length': info.size,
    ETag: etag,
    'Cache-Control': 'private, max-age=86400, immutable',
    'Content-Security-Policy': "default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="screenshot"; filename*=UTF-8''${encodedName}`,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(createReadStream(diskPath), res).catch(() => {
    if (!res.writableEnded) res.destroy();
  });
}

export function normalizeImageIdList(rawIds, maxCount, label) {
  if (rawIds === undefined || rawIds === null) return [];
  if (!Array.isArray(rawIds)) fail(400, `${label}列表格式无效。`);
  const unique = [];
  const seen = new Set();
  for (const raw of rawIds) {
    if (typeof raw !== 'string') fail(400, `${label}标识无效。`);
    const id = raw.trim();
    if (!id) continue;
    if (!/^[a-f0-9]{32}$/.test(id)) fail(400, `${label}标识格式无效。`);
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length > maxCount) {
    fail(400, `${label}最多上传 ${maxCount} 张。`);
  }
  return unique;
}

export function syncIssueImagesTx(issueId, userId, problemIds, solutionIds) {
  const overlap = problemIds.find((id) => solutionIds.includes(id));
  if (overlap) fail(400, '同一张图片不能重复绑定到问题截图和解决截图。');

  const existingRows = db.prepare(`
    SELECT id, storage_name AS storageName
    FROM dev_issue_files
    WHERE issue_id = ? AND comment_id IS NULL
  `).all(issueId);
  const existingMap = new Map(existingRows.map((r) => [r.id, r]));

  const desiredEntries = [
    ...problemIds.map((id, index) => ({ id, slot: 'problem', sortOrder: index })),
    ...solutionIds.map((id, index) => ({ id, slot: 'solution', sortOrder: index })),
  ];
  const desiredSet = new Set(desiredEntries.map((e) => e.id));

  const fetchFile = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, uploader_id AS uploaderId
    FROM dev_issue_files
    WHERE id = ?
  `);
  const bindStmt = db.prepare(`
    UPDATE dev_issue_files
    SET issue_id = ?, comment_id = NULL, slot = ?, sort_order = ?
    WHERE id = ?
  `);

  for (const entry of desiredEntries) {
    const f = fetchFile.get(entry.id);
    if (!f) fail(400, '所选截图不存在或已过期，请重新上传。');
    if (f.commentId !== null) fail(400, '该图片已关联至评论，请重新上传。');
    if (f.issueId !== null && f.issueId !== issueId) {
      fail(403, '该图片已归属其他问题记录。');
    }
    if (f.issueId === null && f.uploaderId !== userId) {
      fail(403, '只能绑定本人上传的截图文件。');
    }
    bindStmt.run(issueId, entry.slot, entry.sortOrder, entry.id);
  }

  const removedStorageNames = [];
  const delStmt = db.prepare('DELETE FROM dev_issue_files WHERE id = ?');
  for (const [oldId, oldRow] of existingMap.entries()) {
    if (!desiredSet.has(oldId)) {
      delStmt.run(oldId);
      if (oldRow.storageName) removedStorageNames.push(oldRow.storageName);
    }
  }
  return removedStorageNames;
}

export function attachCommentImagesTx(issueId, commentId, userId, imageIds) {
  if (!imageIds.length) return;
  const fetchFile = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, uploader_id AS uploaderId
    FROM dev_issue_files
    WHERE id = ?
  `);
  const bindStmt = db.prepare(`
    UPDATE dev_issue_files
    SET issue_id = ?, comment_id = ?, slot = 'comment', sort_order = ?
    WHERE id = ?
  `);
  imageIds.forEach((id, idx) => {
    const f = fetchFile.get(id);
    if (!f) fail(400, '评论附图不存在或已过期，请重新上传。');
    if (f.issueId !== null || f.commentId !== null) {
      fail(400, '该评论附图已被使用，请重新上传。');
    }
    if (f.uploaderId !== userId) {
      fail(403, '只能附加本人上传的评论截图。');
    }
    bindStmt.run(issueId, commentId, idx, id);
  });
}

export function loadFilesByIssueIds(issueIds) {
  const byIssue = new Map();
  if (!issueIds.length) return byIssue;
  const placeholders = issueIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, slot, sort_order AS sortOrder,
           original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes, created_at AS createdAt
    FROM dev_issue_files
    WHERE issue_id IN (${placeholders}) AND comment_id IS NULL
    ORDER BY slot ASC, sort_order ASC, created_at ASC
  `).all(...issueIds);
  for (const row of rows) {
    let bucket = byIssue.get(row.issueId);
    if (!bucket) {
      bucket = { problem: [], solution: [] };
      byIssue.set(row.issueId, bucket);
    }
    const formatted = formatFileRecord(row);
    if (row.slot === 'solution') bucket.solution.push(formatted);
    else bucket.problem.push(formatted);
  }
  return byIssue;
}

export async function unlinkFilesQuietly(storageNames) {
  for (const name of storageNames) {
    if (name) {
      await rm(join(devIssueFilesRoot, name), { force: true }).catch(() => {});
    }
  }
}
