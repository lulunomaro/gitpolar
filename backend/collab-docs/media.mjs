/**
 * @file       media.mjs
 * @brief      协作文档配图流式上传、光栅魔数校验、安全读取与磁盘清理（复用 core/upload.mjs）。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { collabDocFilesRoot } from '../config.mjs';
import { detectRasterImageFormat, streamRawUploadToFile } from '../core/upload.mjs';
import { MAX_COLLAB_IMAGE_BYTES, ensureCollabDocsSchema } from './schema.mjs';

ensureCollabDocsSchema();

const IMAGE_SIZE_LIMIT_MSG = '单张文档图片大小不能超过 16 MiB。';
const IMAGE_EMPTY_MSG = '上传的图片内容为空。';
const IMAGE_FORMAT_MSG = '仅支持上传 PNG、JPEG、WebP 或 GIF 图片。';

function cleanImageFileName(raw) {
  const val = String(raw ?? '').replace(/[\r\n\t\0]+/g, ' ').trim();
  if (val.length > 120) fail(400, '图片文件名最多 120 个字。');
  return val;
}

/**
 * @brief      流式接收文档配图二进制上传，先落临时文件校验光栅魔数，通过后原子重命名落盘并登记数据库。
 */
export async function uploadCollabImage(req, user, params) {
  if (!user?.id) fail(401, '请先登录后再访问协作文档。');
  if (user.agency) fail(403, '公司代理账号仅可访问采购工作区。');

  if (Number(req.headers?.['content-length']) > MAX_COLLAB_IMAGE_BYTES) {
    fail(413, IMAGE_SIZE_LIMIT_MSG);
  }

  await mkdir(collabDocFilesRoot, { recursive: true });
  const id = randomUUID();
  const tmpPath = join(collabDocFilesRoot, `.tmp-${id}`);

  const { sizeBytes, sha256, headBytes } = await streamRawUploadToFile(req, tmpPath, {
    maxBytes: MAX_COLLAB_IMAGE_BYTES,
    limitMessage: IMAGE_SIZE_LIMIT_MSG,
    emptyMessage: IMAGE_EMPTY_MSG,
    openFlags: 'wx',
    fileMode: 0o600,
    fsync: true,
    headBytesLen: 32,
  });

  let finalPath = null;
  try {
    const fmt = detectRasterImageFormat(headBytes, { allowBmp: false });
    if (!fmt) {
      fail(422, IMAGE_FORMAT_MSG);
    }

    const searchParams = params instanceof URLSearchParams ? params : new URLSearchParams();
    const storageName = `${id}${fmt.ext}`;
    const rawName = cleanImageFileName(searchParams.get('name') || `配图${fmt.ext}`) || `配图${fmt.ext}`;
    const docIdParam = searchParams.get('docId');
    const docId = docIdParam && /^[1-9]\d*$/.test(docIdParam)
      ? (db.prepare('SELECT id FROM collab_docs WHERE id = ?').get(Number(docIdParam))?.id || null)
      : null;

    const targetPath = join(collabDocFilesRoot, storageName);
    await rename(tmpPath, targetPath);
    finalPath = targetPath;

    db.prepare(`
      INSERT INTO collab_doc_files(id, doc_id, uploader_id, original_name, mime_type, ext, size_bytes, sha256, storage_name, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, docId, user.id, rawName, fmt.mime, fmt.ext, sizeBytes, sha256, storageName, now());

    return {
      file: {
        id,
        name: rawName,
        mimeType: fmt.mime,
        size: sizeBytes,
        url: `/api/collab-docs/images/${id}`,
      },
    };
  } catch (err) {
    await rm(finalPath || tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * @brief      安全流式下发已上传的协作文档配图（支持 GET / HEAD，强制 nosniff）。
 */
export async function serveCollabImage(req, res, fileId) {
  const row = db.prepare('SELECT * FROM collab_doc_files WHERE id = ?').get(fileId);
  if (!row) fail(404, '找不到该文档图片。');
  const fullPath = join(collabDocFilesRoot, row.storage_name);
  let handle;
  try {
    handle = await open(fullPath, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT') fail(404, '该文档图片文件不存在。');
    throw err;
  }
  try {
    const info = await handle.stat();
    res.writeHead(200, {
      'Content-Type': row.mime_type,
      'Content-Length': info.size,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req?.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

/**
 * @brief      批量清理文档关联的磁盘配图文件（删除文档时调用）。
 */
export async function removeCollabImageFiles(storageNames = []) {
  for (const name of storageNames) {
    if (name) {
      await rm(join(collabDocFilesRoot, name), { force: true }).catch(() => {});
    }
  }
}
