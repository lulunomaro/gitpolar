import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, link, unlink, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { db } from './store.mjs';
import { dataRoot, maxLfsBytes } from './config.mjs';
import { json, fail } from './auth.mjs';
import { canWriteRepository, commitFiles, fileContent, filePath, git, resolveRef } from './git.mjs';
import { objectPath } from './lfs.mjs';
import { officePreview } from './office-preview.mjs';

const documentLimit = 48 * 1024 * 1024;
const validOid = /^[0-9a-f]{40}$/;
const zero = '0'.repeat(40);
export async function officeSource(repo, ref, path, max) {
  const file = await fileContent(repo, ref, path);
  if (file.size > max) fail(413, '文件超过在线打开的大小限制。');
  if (file.lfs && !file.lfsAvailable) fail(409, '此版本的 Git LFS 原件尚未上传。');
  return {
    file,
    bytes: () =>
      file.lfs
        ? readFile(objectPath(repo, file.lfsOid))
        : git(repo.name, ['cat-file', 'blob', file.oid], { buffer: true, max }),
  };
}
async function readDocument(req) {
  if (Number(req.headers['content-length']) > documentLimit) fail(413, 'Word 文档超过 48 MiB。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > documentLimit) fail(413, 'Word 文档超过 48 MiB。');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let valid = false;
  try {
    let entries = 0,
      hasBody = false,
      macro = false;
    const parts = unzipSync(bytes, {
      filter: (entry) => {
        if (++entries > 8000) throw Error('too many parts');
        if (entry.name === 'word/document.xml') hasBody = entry.originalSize > 0;
        if (/vbaproject\.bin$/i.test(entry.name)) macro = true;
        return entry.name === '[Content_Types].xml' && entry.originalSize < 1024 * 1024;
      },
    });
    valid =
      !macro &&
      hasBody &&
      /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml/.test(
        strFromU8(parts['[Content_Types].xml']),
      );
  } catch {
    /* Invalid ZIP or document content types. */
  }
  if (!valid) fail(422, '请选择有效的 DOCX 文档。');
  return bytes;
}
async function lfsAttribute(repo, head, path) {
  if (!head) return false;
  const dir = join(dataRoot, 'tmp');
  await mkdir(dir, { recursive: true });
  const index = join(dir, randomUUID() + '.index'),
    env = { GIT_INDEX_FILE: index };
  try {
    await git(repo.name, ['read-tree', head], { env });
    const output = await git(repo.name, ['check-attr', '--cached', '-z', 'filter', '--', path], { env });
    return output.split('\0')[2] === 'lfs';
  } finally {
    await unlink(index).catch(() => {});
  }
}
async function storeLfs(repo, bytes) {
  const oid = createHash('sha256').update(bytes).digest('hex');
  const target = objectPath(repo, oid),
    tmp = target + '.' + randomUUID();
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(tmp, bytes, { flag: 'wx' });
    try {
      await link(tmp, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if ((await stat(target)).size !== bytes.length) fail(409, 'LFS 对象长度不匹配。');
    db.prepare(
      'INSERT INTO lfs_objects(repo_id,oid,size,complete) VALUES(?,?,?,1) ON CONFLICT(repo_id,oid) DO UPDATE SET size=excluded.size,complete=1',
    ).run(repo.id, oid, bytes.length);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`);
}
async function entry(repo, head, path) {
  if (!head) return null;
  try {
    return await fileContent(repo, head, path);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}
async function saveDocument(req, repo, user, params, path, source) {
  const branch = params.get('branch'),
    base = params.get('base'),
    create = params.get('new') === '1';
  const message = params.get('message')?.trim();
  if (repo.kind === 'album' || !canWriteRepository(repo, user)) fail(403, '需要普通仓库的写入权限。');
  if (
    !branch ||
    branch.startsWith('-') ||
    (await git(null, ['check-ref-format', 'refs/heads/' + branch], { result: true })).code
  )
    fail(400, '请选择可写分支。');
  if (
    !validOid.test(base || '') ||
    !message ||
    message.length > 240 ||
    extname(path).toLowerCase() !== '.docx'
  )
    fail(400, '请填写 DOCX 路径、版本和提交说明。');
  const fullRef = 'refs/heads/' + branch;
  const head =
    (await git(repo.name, ['show-ref', '--verify', '--hash', fullRef], { allowFailure: true })).trim() ||
    null;
  if (
    !head &&
    !(
      branch === 'main' &&
      create &&
      base === zero &&
      !(await git(repo.name, ['for-each-ref', '--count=1', 'refs/heads'])).trim()
    )
  )
    fail(409, '分支已删除或不可写，请重新打开文档。');
  if (
    head &&
    (base === zero ||
      (await git(repo.name, ['merge-base', '--is-ancestor', base, head], { result: true })).code)
  )
    fail(409, '分支历史已改变，请下载草稿并重新打开。');
  const current = await entry(repo, head, path);
  if (create && current) fail(409, '同一路径已有文件。请另取文件名。');
  if (!create && (!current || (await entry(repo, base, path))?.oid !== current.oid))
    fail(409, '这份文档已有新版本。请下载草稿，再打开最新版本合并修改。');
  const lock = db.prepare('SELECT owner_id FROM locks WHERE repo_id=? AND path=?').get(repo.id, path);
  if (lock && lock.owner_id !== user.id) fail(409, '文件已由其他成员锁定。');
  const bytes = source ?? (await readDocument(req));
  if (bytes.length > documentLimit) fail(413, 'Word 文档超过 48 MiB。');
  const lfs = current?.lfs || (await lfsAttribute(repo, head, path));
  if (lfs && bytes.length > maxLfsBytes) fail(413, '文档超过仓库的 Git LFS 大小限制。');
  const content = lfs ? await storeLfs(repo, bytes) : bytes;
  const blob = (await git(repo.name, ['hash-object', '-w', '--stdin'], { input: content })).trim();
  if (current?.oid === blob) return { oid: head, unchanged: true, path, branch };
  const oid = await commitFiles(repo, user, branch, [{ path }], message, head, new Map([[path, blob]]));
  return { oid, path, branch };
}
export async function officeApi(req, res, repo, user, action, params, publish) {
  const path = filePath(params.get('path')),
    ref = params.get('ref') || 'main';
  if (['office/create', 'office/room', 'office/changes', 'office/checkpoint'].includes(action)) {
    const { collaborationApi } = await import('./office-rooms.mjs');
    return collaborationApi(req, res, repo, user, action, params, path, {
      source: officeSource, save: saveDocument, publish, limit: documentLimit,
    });
  }
  if (action === 'office/document' && req.method === 'PUT') {
    const result = await saveDocument(req, repo, user, params, path);
    if (!result.unchanged) {
      try {
        await publish(result.branch, result.oid);
      } catch (error) {
        console.error('Office commit notification:', error.message);
      }
    }
    return json(res, result);
  }
  if (req.method !== 'GET') fail(405, '此 Office 操作不支持该请求。');
  const oid = await resolveRef(repo, ref);
  if (action === 'office/document' && /\.docx$/i.test(path)) {
    const source = await officeSource(repo, oid, path, documentLimit);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    return res.end(await source.bytes());
  }
  if (!['office/preview', 'office/slide', 'office/document'].includes(action))
    fail(404, '未找到 Office 操作。');
  return officePreview(req, res, repo, oid, path, action, params, officeSource);
}
