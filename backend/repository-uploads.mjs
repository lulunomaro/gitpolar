import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm, rmdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { fail } from './auth.mjs';
import { lfsRoot } from './config.mjs';
import { extractMultipartBoundary, parseContentDisposition, sharedUploadGate } from './core/upload.mjs';
import { branchOverview, commitFiles, filePath, git, lfsPointer, ZERO } from './git.mjs';
import { verifyWebPointer, webLfsPointerFromFile } from './lfs.mjs';

const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 ** 3; // 5 GiB
const ALLOWED_FORM_FIELDS = new Set(['branch', 'expectedHead', 'directory', 'message']);
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;
const POINTER_HEAD_BYTES = 1024;

function parsePositiveBytes(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const configuredFileBytes = parsePositiveBytes(process.env.WEB_UPLOAD_MAX_FILE_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
const configuredTotalBytes = Math.max(
  configuredFileBytes,
  parsePositiveBytes(process.env.WEB_UPLOAD_MAX_TOTAL_BYTES, DEFAULT_MAX_UPLOAD_BYTES),
);

export const uploadLimits = {
  files: 10,
  fileBytes: configuredFileBytes,
  totalBytes: configuredTotalBytes,
};
const requestLimit = uploadLimits.totalBytes + 256 * 1024; // multipart framing and form fields

async function writeAllToHandle(handle, slice) {
  let offset = 0;
  while (offset < slice.length) {
    const { bytesWritten } = await handle.write(slice, offset, slice.length - offset);
    if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
      throw new Error('写入上传临时文件失败。');
    }
    offset += bytesWritten;
  }
}

async function readMultipartToDisk(req, batchDir) {
  const boundary = extractMultipartBoundary(req.headers['content-type'] || '', {
    nonMultipartStatus: 415,
    nonMultipartMessage: '请通过文件选择器上传文件。',
  });
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > requestLimit) {
    fail(413, '文件超过网页上传限制，请分批上传或使用 Git LFS。');
  }

  await mkdir(batchDir, { recursive: true });
  const dashBoundary = Buffer.from('--' + boundary);
  const crlfDashBoundary = Buffer.from('\r\n--' + boundary);
  const keepTail = crlfDashBoundary.length - 1;
  const headerSep = Buffer.from('\r\n\r\n');
  const maxParts = uploadLimits.files + 16;

  let state = 'preamble';
  let buf = Buffer.alloc(0);
  let totalRead = 0;
  let totalFileBytes = 0;
  let partCount = 0;
  const fields = {};
  const files = [];

  let currentFieldName = '';
  let fieldChunks = [];
  let fieldBytes = 0;

  let fileHandle = null;
  let currentFile = null;

  const appendFileSlice = async (slice) => {
    if (!slice.length) return;
    currentFile.size += slice.length;
    totalFileBytes += slice.length;
    if (currentFile.size > uploadLimits.fileBytes || totalFileBytes > uploadLimits.totalBytes) {
      req.resume?.();
      fail(413, '文件超过网页上传限制，请分批上传或使用 Git LFS。');
    }
    if (currentFile.headLen < POINTER_HEAD_BYTES) {
      const take = Math.min(POINTER_HEAD_BYTES - currentFile.headLen, slice.length);
      currentFile.headChunks.push(Buffer.from(slice.subarray(0, take)));
      currentFile.headLen += take;
    }
    currentFile.sha.update(slice);
    await writeAllToHandle(fileHandle, slice);
  };

  const finishCurrentFile = async () => {
    if (!fileHandle || !currentFile) return;
    await fileHandle.close();
    fileHandle = null;
    files.push({
      name: currentFile.name,
      tempPath: currentFile.tempPath,
      size: currentFile.size,
      sha256: currentFile.sha.digest('hex'),
      headBytes: Buffer.concat(currentFile.headChunks, currentFile.headLen),
    });
    currentFile = null;
  };

  const iterable = typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req;
  try {
    for await (const rawChunk of iterable) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalRead += chunk.length;
      if (totalRead > requestLimit) {
        req.resume?.();
        fail(413, '文件超过网页上传限制，请分批上传或使用 Git LFS。');
      }
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      let progress = true;
      while (progress && state !== 'done') {
        progress = false;
        if (state === 'preamble') {
          const idx = buf.indexOf(dashBoundary);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '文件上传表单不完整。');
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
            fail(400, '文件上传表单不完整。');
          }
        } else if (state === 'headers') {
          const sepIdx = buf.indexOf(headerSep);
          if (sepIdx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '文件上传表单不完整。');
            break;
          }
          const headerText = buf.subarray(0, sepIdx).toString('utf8');
          buf = buf.subarray(sepIdx + 4);
          partCount += 1;
          if (partCount > maxParts) fail(400, `请一次选择 1–${uploadLimits.files} 个文件。`);
          const { name, filename } = parseContentDisposition(headerText);
          if (name === 'files') {
            if (filename === null) fail(400, `请一次选择 1–${uploadLimits.files} 个文件。`);
            if (files.length >= uploadLimits.files) fail(400, `请一次选择 1–${uploadLimits.files} 个文件。`);
            const tempPath = join(batchDir, `part-${files.length}-${randomUUID()}.tmp`);
            fileHandle = await open(tempPath, 'wx', 0o600);
            currentFile = {
              name: filename,
              tempPath,
              size: 0,
              sha: createHash('sha256'),
              headChunks: [],
              headLen: 0,
            };
            state = 'file-body';
          } else {
            currentFieldName = filename === null && ALLOWED_FORM_FIELDS.has(name) ? name : '';
            fieldChunks = [];
            fieldBytes = 0;
            state = 'field-body';
          }
          progress = true;
        } else if (state === 'file-body') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            await appendFileSlice(buf.subarray(0, idx));
            await finishCurrentFile();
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
            buf = Buffer.from(buf.subarray(safeLen));
          }
        }
      }
    }
    if (state !== 'done') fail(400, '文件上传表单不完整。');
    return { fields, files };
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    req.resume?.();
    throw error;
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
  }
}

function uploadPath(directory, name) {
  if (!name || name.includes('/')) fail(400, '文件名无效。');
  const path = filePath(directory ? `${directory}/${name}` : name);
  if (Buffer.byteLength(path) > 1024 || /[\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(part => /^\.git$/i.test(part) || Buffer.byteLength(part) > 255)) fail(400, '仓库文件路径无效。');
  return path;
}

export async function uploadRepositoryFiles(req, repo, user) {
  if (repo.kind === 'album') fail(409, '请在相册的「照片投稿」里上传照片。');
  return sharedUploadGate.run(async () => {
    const batchDir = join(lfsRoot, repo.id, '.web-upload-tmp', randomUUID());
    try {
      const { fields, files: selected } = await readMultipartToDisk(req, batchDir);
      const branch = fields.branch, expected = fields.expectedHead;
      const directory = filePath(fields.directory ?? '', true);
      const message = fields.message;
      if (typeof branch !== 'string' || !branch || typeof expected !== 'string' || !/^[0-9a-f]{40}$/.test(expected))
        fail(400, '请选择分支并提供页面上显示的提交版本。');
      if (typeof message !== 'string' || !message.trim() || message.length > 300) fail(400, '请填写 1–300 字的提交说明。');
      if (!selected.length || selected.length > uploadLimits.files)
        fail(400, `请一次选择 1–${uploadLimits.files} 个文件。`);
      if (selected.some(f => f.size > uploadLimits.fileBytes) || selected.reduce((n, f) => n + f.size, 0) > uploadLimits.totalBytes)
        fail(413, '文件超过网页上传限制，请分批上传或使用 Git LFS。');
      const paths = selected.map(file => uploadPath(directory, file.name));
      if (new Set(paths).size !== paths.length) fail(400, '本次选择的文件重名。');
      const { branches, defaultBranch } = await branchOverview(repo);
      const parent = branches.find(b => b.name === branch)?.oid;
      if ((parent || ZERO) !== expected || (!parent && (branches.length || branch !== defaultBranch)))
        fail(409, '目标分支已变更，请刷新后重新选择文件。');

      const files = selected.map((file, i) => {
        const path = paths[i];
        return {
          path,
          async prepareBlob(env) {
            if (parent) {
              const entry = await git(repo.name, ['ls-tree', '-z', parent, '--', path], { env: { ...env, GIT_LITERAL_PATHSPECS: '1' } });
              if (entry && !/^100(?:644|755) blob /.test(entry)) fail(409, '目标路径不是普通文件：' + path);
              if (entry.startsWith('100755 ')) this.mode = '100755';
            }
            const attributes = await git(repo.name, ['check-attr', '--cached', '-z', 'filter', '--', path], { env });
            if (attributes.split('\0')[2] === 'lfs') {
              const pointerText = await webLfsPointerFromFile(repo, file.tempPath, file.sha256, file.size);
              return (await git(repo.name, ['hash-object', '-w', '--stdin'], { input: pointerText })).trim();
            }
            if (file.size <= POINTER_HEAD_BYTES) {
              const pointer = lfsPointer(file.headBytes);
              if (pointer) await verifyWebPointer(repo, pointer);
            }
            return (await git(repo.name, ['hash-object', '-w', '--no-filters', '--', file.tempPath])).trim();
          },
        };
      });
      // Git reads attributes from the staged tree, including an attributes file in this very batch.
      files.sort((a, b) => Number(posix.basename(b.path) === '.gitattributes') - Number(posix.basename(a.path) === '.gitattributes'));
      const oid = await commitFiles(repo, user, branch, files, message.trim(), parent || null);
      return { oid, branch, paths };
    } finally {
      await rm(batchDir, { recursive: true, force: true }).catch(() => {});
      await rmdir(join(lfsRoot, repo.id, '.web-upload-tmp')).catch(() => {});
    }
  });
}
