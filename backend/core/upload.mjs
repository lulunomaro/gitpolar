/**
 * @file       upload.mjs
 * @brief      统一流式 multipart 文件上传解析、全站并发闸门、安全文件流（Range/Inline/TextPreview）与导出编码工具。
 */

import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { contentDisposition, fail, json } from '../auth.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89_MAGIC = Buffer.from('GIF89a', 'ascii');
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');

/**
 * @brief      基于文件头魔数检测光栅图片格式（PNG / JPEG / WebP / GIF，可选 BMP）。
 * @returns    {{ mime: string, ext: string, exts: string[] } | null}
 */
export function detectRasterImageFormat(bytes, { allowBmp = false } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3) return null;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mime: 'image/png', ext: '.png', exts: ['.png'] };
  }
  if (bytes.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { mime: 'image/jpeg', ext: '.jpg', exts: ['.jpg', '.jpeg'] };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).equals(RIFF_MAGIC) &&
    bytes.subarray(8, 12).equals(WEBP_MAGIC)
  ) {
    return { mime: 'image/webp', ext: '.webp', exts: ['.webp'] };
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).equals(GIF87_MAGIC) || bytes.subarray(0, 6).equals(GIF89_MAGIC))
  ) {
    return { mime: 'image/gif', ext: '.gif', exts: ['.gif'] };
  }
  if (allowBmp && bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp', exts: ['.bmp'] };
  }
  return null;
}

export const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.vbs',
  '.vbe',
  '.ps1',
  '.dll',
  '.sys',
]);

export const DEFAULT_INLINE_IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);

export const DEFAULT_INLINE_VIDEO_MIMES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.ogg', 'video/ogg'],
]);

export const DEFAULT_TEXT_PREVIEW_EXTS = new Set([
  '.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx', '.hxx', '.s', '.ld', '.ino', '.cmake', '.mk',
  '.py', '.pyw', '.pyi', '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.csv', '.log', '.xml', '.sh',
]);

/**
 * @brief      创建有界并发上传闸门，保证异常或提前退出均在 finally 中严格归还名额。
 */
export function createUploadGate(maxConcurrent = 4) {
  const limit = Number(maxConcurrent);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new TypeError('[upload] maxConcurrent must be a positive integer');
  }
  let active = 0;
  return {
    maxConcurrent: limit,
    get active() {
      return active;
    },
    async run(fn) {
      if (active >= limit) {
        fail(429, '当前上传请求较多，请稍后重试。');
      }
      active++;
      try {
        return await fn();
      } finally {
        active = Math.max(0, active - 1);
      }
    },
  };
}

export const sharedUploadGate = createUploadGate(4);

export function sanitizeFileName(name) {
  const base = String(name || 'file')
    .replace(/[\r\n\0/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = base || 'file';
  return safe.length > 180 ? safe.slice(0, 180) : safe;
}

export function extractFileExt(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  return extname(lower);
}

export function normalizeExtensionList(raw, filePresets = {}, fallbackPreset = 'all') {
  const fallbackExts =
    filePresets?.[fallbackPreset]?.extensions || filePresets?.all?.extensions || [];
  const hasExplicit =
    (Array.isArray(raw) && raw.length > 0) || (typeof raw === 'string' && raw.trim().length > 0);
  if (!hasExplicit && fallbackPreset === 'any') {
    return [];
  }
  let list = [];
  if (Array.isArray(raw) && raw.length > 0) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(/[\s,，;；]+/);
  } else {
    list = fallbackExts;
  }
  const normalized = [];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase().replace(/^\*/, '');
    if (!clean) continue;
    const withDot = clean.startsWith('.') ? clean : `.${clean}`;
    if (!/^\.[a-z0-9][a-z0-9._-]{0,20}$/.test(withDot)) continue;
    if (BLOCKED_UPLOAD_EXTENSIONS.has(withDot)) continue;
    if (!normalized.includes(withDot)) normalized.push(withDot);
  }
  if (normalized.length) return normalized;
  return fallbackPreset === 'any' ? [] : (filePresets?.all?.extensions || fallbackExts);
}

export function isAllowedUploadExt(filename, allowedExtensions) {
  const lower = String(filename || '').toLowerCase();
  const singleExt = extname(lower);
  if (BLOCKED_UPLOAD_EXTENSIONS.has(singleExt)) return false;
  if (!allowedExtensions || !allowedExtensions.length) return true;
  return allowedExtensions.some((ext) => lower.endsWith(String(ext).toLowerCase()));
}

export function extractMultipartBoundary(
  contentType,
  {
    nonMultipartStatus = 415,
    nonMultipartMessage = '请使用文件表单上传文件。',
    maxBoundaryLen = 70,
  } = {},
) {
  if (!/^multipart\/form-data\s*;/i.test(contentType || '')) {
    fail(nonMultipartStatus, nonMultipartMessage);
  }
  const m = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary || boundary.length > maxBoundaryLen || /[\r\n]/.test(boundary)) {
    fail(400, '上传表单缺少有效的分隔边界。');
  }
  return boundary;
}

export function parseContentDisposition(headerBlock) {
  const lines = String(headerBlock || '').split(/\r\n/);
  const cdLine = lines.find((l) => /^content-disposition\s*:/i.test(l));
  const ctLine = lines.find((l) => /^content-type\s*:/i.test(l));
  const contentType = ctLine
    ? ctLine.replace(/^content-type\s*:\s*/i, '').trim()
    : 'application/octet-stream';
  if (!cdLine) return { name: '', filename: null, contentType };
  const nameMatch = /;\s*name="([^"]*)"/i.exec(cdLine) || /;\s*name=([^;\s]+)/i.exec(cdLine);
  const name = nameMatch ? nameMatch[1] : '';
  let filename = null;
  const starMatch = /;\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(cdLine);
  if (starMatch) {
    try {
      filename = decodeURIComponent(starMatch[1].trim());
    } catch {
      filename = starMatch[1].trim();
    }
  } else {
    const fileMatch =
      /;\s*filename="((?:\\.|[^"\\])*)"/i.exec(cdLine) || /;\s*filename=([^;\s]+)/i.exec(cdLine);
    if (fileMatch) {
      filename = fileMatch[1].replace(/\\(.)/g, '$1').replace(/%22/gi, '"');
    }
  }
  return { name, filename, contentType };
}

async function writeAllToHandle(handle, slice) {
  let offset = 0;
  while (offset < slice.length) {
    const { bytesWritten } = await handle.write(slice, offset, slice.length - offset);
    if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
      throw new Error('写入文件失败。');
    }
    offset += bytesWritten;
  }
}

/**
 * @brief      流式解析单文件 multipart/form-data 请求并落盘临时文件，同时增量计算 SHA-256 与可选文件头魔数字节。
 * @param      options.maxFileBytes        null 表示不限单文件体积（homework 模式），正整数表示字节上限
 * @param      options.maxRequestOverhead  请求头与普通字段额外允许字节数（默认 256 KiB）
 * @param      options.allowedFields       允许采集的普通文本字段集合（默认 Set(['questionId'])）
 * @param      options.fileFieldNames      接受的文件表单字段名集合（默认 Set(['file'])）
 * @param      options.headBytesLen        可选采集前 N 字节用于魔数检测（默认 0）
 * @param      options.gate                并发控制闸门（默认 sharedUploadGate）
 */
export async function parseMultipartUploadToFile(
  req,
  tmpPath,
  {
    maxFileBytes = null,
    maxRequestOverhead = 256 * 1024,
    allowedFields = new Set(['questionId']),
    fileFieldNames = new Set(['file']),
    maxParts = 16,
    headBytesLen = 0,
    openFlags = 'w',
    fileMode = 0o640,
    nonMultipartStatus = 415,
    nonMultipartMessage = '请使用文件表单上传文件。',
    maxBoundaryLen = 70,
    maxFileBytesMessage = null,
    emptyFileMessage = '不能上传空文件。',
    missingFileMessage = '请选择要上传的文件。',
    gate = sharedUploadGate,
  } = {},
) {
  const boundary = extractMultipartBoundary(req.headers?.['content-type'] || '', {
    nonMultipartStatus,
    nonMultipartMessage,
    maxBoundaryLen,
  });
  const hasMaxLimit = Number.isFinite(maxFileBytes) && maxFileBytes > 0;
  const maxRequestBytes = hasMaxLimit ? maxFileBytes + maxRequestOverhead : Infinity;
  const maxMbLabel = hasMaxLimit ? Math.round(maxFileBytes / 1024 / 1024) : 0;
  const overLimitRequestMsg = maxFileBytesMessage || `上传文件过大（单文件上限 ${maxMbLabel} MiB）。`;
  const overLimitFileMsg = maxFileBytesMessage || `文件大小不能超过 ${maxMbLabel} MiB。`;

  if (hasMaxLimit) {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxRequestBytes) {
      fail(413, overLimitRequestMsg);
    }
  }

  const allowedFieldSet =
    allowedFields instanceof Set ? allowedFields : new Set(allowedFields || []);
  const fileFieldSet =
    fileFieldNames instanceof Set ? fileFieldNames : new Set(fileFieldNames || ['file']);
  const captureHeadLen = Math.max(0, Math.trunc(Number(headBytesLen) || 0));
  const effectiveGate = gate || sharedUploadGate;

  return effectiveGate.run(async () => {
    const dashBoundary = Buffer.from('--' + boundary);
    const crlfDashBoundary = Buffer.from('\r\n--' + boundary);
    const keepTail = crlfDashBoundary.length - 1;
    const headerSep = Buffer.from('\r\n\r\n');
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
    let rawFileName = '';
    let fileMime = 'application/octet-stream';
    let fileSize = 0;
    const headChunks = [];
    let headCollected = 0;
    const sha = createHash('sha256');

    const appendFileSlice = async (slice) => {
      if (!slice.length) return;
      fileSize += slice.length;
      if (hasMaxLimit && fileSize > maxFileBytes) {
        fail(413, overLimitFileMsg);
      }
      if (captureHeadLen > 0 && headCollected < captureHeadLen) {
        const take = Math.min(captureHeadLen - headCollected, slice.length);
        headChunks.push(Buffer.from(slice.subarray(0, take)));
        headCollected += take;
      }
      sha.update(slice);
      await writeAllToHandle(fileHandle, slice);
    };

    const iterable =
      typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req;

    try {
      for await (const rawChunk of iterable) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalRead += chunk.length;
        if (hasMaxLimit && totalRead > maxRequestBytes) {
          req.resume?.();
          fail(413, overLimitRequestMsg);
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
              fail(400, '上传表单边界格式无效。');
            }
          } else if (state === 'headers') {
            const sepIdx = buf.indexOf(headerSep);
            if (sepIdx === -1) {
              if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单头信息过长。');
              break;
            }
            const headerText = buf.subarray(0, sepIdx).toString('utf8');
            buf = buf.subarray(sepIdx + 4);
            partCount++;
            if (partCount > maxParts) fail(400, '上传表单字段过多。');
            const { name, filename, contentType } = parseContentDisposition(headerText);
            if (filename !== null && fileFieldSet.has(name)) {
              if (hasFile) fail(400, '每次请求仅支持上传一个文件。');
              hasFile = true;
              rawFileName = filename;
              fileName = sanitizeFileName(filename);
              fileMime = contentType || 'application/octet-stream';
              fileHandle = await open(tmpPath, openFlags, fileMode);
              state = 'file-body';
            } else {
              currentFieldName = allowedFieldSet.has(name) ? name : '';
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
              const slice = buf.subarray(0, idx);
              if (currentFieldName) {
                fieldBytes += slice.length;
                if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
                fieldChunks.push(Buffer.from(slice));
                fields[currentFieldName] = Buffer.concat(fieldChunks).toString('utf8');
              }
              buf = buf.subarray(idx + crlfDashBoundary.length);
              state = 'after-boundary';
              progress = true;
            } else if (buf.length > keepTail) {
              const safeLen = buf.length - keepTail;
              if (currentFieldName) {
                fieldBytes += safeLen;
                if (fieldBytes > MAX_FIELD_BYTES) fail(400, '表单字段内容过长。');
                fieldChunks.push(Buffer.from(buf.subarray(0, safeLen)));
              }
              buf = buf.subarray(safeLen);
            }
          }
        }
      }

      if (state !== 'done' || !hasFile) {
        fail(400, missingFileMessage);
      }
      if (fileSize <= 0) {
        fail(400, emptyFileMessage);
      }
      return {
        fields,
        fileName,
        rawFileName,
        mimeType: fileMime,
        sizeBytes: fileSize,
        sha256: sha.digest('hex'),
        ...(captureHeadLen > 0 ? { headBytes: Buffer.concat(headChunks, headCollected) } : {}),
      };
    } catch (error) {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
        fileHandle = null;
      }
      req.resume?.();
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
    }
  });
}

/**
 * @brief      流式接收裸二进制（raw body）上传并落盘至目标/临时文件，增量计算 SHA-256、字节数与文件头魔数。
 * @note       供 procurement/files.mjs（STEP/STP/DWG/Gerber/图片/发票）与 collab-docs（文档配图）统一复用，
 *             避免整文件缓冲入内存并保证超限 413/异常自动清理。
 */
export async function streamRawUploadToFile(
  req,
  targetPath,
  {
    maxBytes = null,
    limitMessage = '上传文件大小超出限制。',
    emptyMessage = '文件为空。',
    rejectContentTypes = null,
    rejectContentTypeMessage = '请直接发送文件字节。',
    openFlags = 'wx',
    fileMode = 0o600,
    fsync = true,
    headBytesLen = 32,
    gate = sharedUploadGate,
  } = {},
) {
  const hasMaxLimit = Number.isFinite(maxBytes) && maxBytes > 0;
  if (hasMaxLimit && Number(req.headers?.['content-length']) > maxBytes) {
    fail(413, limitMessage);
  }
  if (rejectContentTypes && rejectContentTypes.test(req.headers?.['content-type'] || '')) {
    fail(415, rejectContentTypeMessage);
  }

  const captureHeadLen = Math.max(0, Math.trunc(Number(headBytesLen) || 0));
  const effectiveGate = gate || sharedUploadGate;

  return effectiveGate.run(async () => {
    const handle = await open(targetPath, openFlags, fileMode);
    const sha = createHash('sha256');
    const headChunks = [];
    let headCollected = 0;
    let sizeBytes = 0;
    let closed = false;

    const iterable =
      typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req;

    try {
      for await (const rawChunk of iterable) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (!chunk.length) continue;
        sizeBytes += chunk.length;
        if (hasMaxLimit && sizeBytes > maxBytes) {
          req.resume?.();
          fail(413, limitMessage);
        }
        if (captureHeadLen > 0 && headCollected < captureHeadLen) {
          const take = Math.min(captureHeadLen - headCollected, chunk.length);
          headChunks.push(Buffer.from(chunk.subarray(0, take)));
          headCollected += take;
        }
        sha.update(chunk);
        await writeAllToHandle(handle, chunk);
      }
      if (sizeBytes <= 0) {
        fail(400, emptyMessage);
      }
      if (fsync) {
        await handle.sync();
      }
      await handle.close();
      closed = true;
      return {
        sizeBytes,
        sha256: sha.digest('hex'),
        headBytes: Buffer.concat(headChunks, headCollected),
      };
    } catch (error) {
      if (!closed) {
        await handle.close().catch(() => {});
        closed = true;
      }
      req.resume?.();
      await rm(targetPath, { force: true }).catch(() => {});
      throw error;
    }
  });
}

/**
 * @brief      安全下发落盘文件：支持文本预览（JSON 截断返回）、白名单媒体 inline + HTTP Range (206/416) 及强制附件下载。
 */
export async function streamStoredFile(
  req,
  res,
  filePath,
  originalName,
  {
    inline = false,
    previewText = false,
    maxTextPreviewBytes = 128 * 1024,
    inlineImageMimes = DEFAULT_INLINE_IMAGE_MIMES,
    inlineVideoMimes = DEFAULT_INLINE_VIDEO_MIMES,
    textPreviewExts = DEFAULT_TEXT_PREVIEW_EXTS,
  } = {},
) {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') fail(404, '文件已不存在。');
    throw error;
  }

  try {
    const info = await handle.stat();
    const ext = extractFileExt(originalName);

    if (previewText) {
      if (!textPreviewExts?.has(ext)) {
        fail(415, '该文件格式不支持文本在线预览，请直接下载查看。');
      }
      const readLen = Math.min(info.size, maxTextPreviewBytes);
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } =
        readLen > 0 ? await handle.read(buf, 0, readLen, 0) : { bytesRead: 0 };
      const text = buf.subarray(0, bytesRead).toString('utf8');
      return json(res, {
        name: originalName,
        ext,
        sizeBytes: info.size,
        truncated: info.size > maxTextPreviewBytes,
        text,
      });
    }

    const safeInlineMime = inline
      ? inlineImageMimes?.get(ext) || inlineVideoMimes?.get(ext) || null
      : null;

    if (safeInlineMime) {
      const rangeHeader = String(req.headers?.range || '').trim();
      const baseHeaders = {
        'Content-Type': safeInlineMime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition('inline', originalName, 'preview'),
      };
      if (rangeHeader && info.size > 0) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (!m || (!m[1] && !m[2])) {
          res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
          res.end();
          return;
        }
        const start = m[1] ? Number(m[1]) : Math.max(0, info.size - Number(m[2]));
        let end = m[2] && m[1] ? Number(m[2]) : info.size - 1;
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= info.size ||
          end < start
        ) {
          res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
          res.end();
          return;
        }
        end = Math.min(end, info.size - 1);
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${info.size}`,
          'Content-Length': chunkLen,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
        return;
      }

      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': info.size,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ autoClose: false }), res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition('attachment', originalName, 'attachment'),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close().catch(() => {});
  }
}

export function safeZipSegment(text, fallback = 'item') {
  const clean = String(text || '')
    .replace(/[\r\n\0/\\:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return (clean || fallback).slice(0, 80);
}

export function csvEscape(value) {
  const raw = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replaceAll('"', '""')}"`;
}
