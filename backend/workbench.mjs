import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, writeFile as writeDiskFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { authenticate, contentDisposition, fail, json, requireOrigin } from './auth.mjs';
import { maxLfsBytes, personalWorkspacesEnabled, workspaceFilesRoot } from './config.mjs';
import { db, now } from './store.mjs';

const DEFAULT_READ_MAX_BYTES = 4 * 1024 * 1024;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function assertWorkbenchServiceUser(user) {
  if (!user?.id) fail(401, '请先登录自己的飞书账号。');
  if (user.agency) fail(403, '代理身份无权访问个人工作区。');
}

function filePath(value) {
  const path = typeof value === 'string' ? value.normalize('NFC') : '';
  if (!path || path.length > 1024 || /[\\\u0000-\u001f\u007f]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || part.length > 255)) {
    fail(400, '请使用有效的相对文件路径。');
  }
  return path;
}

export async function ownerDirectory(userId) {
  // 根目录由部署时在机械盘上创建。磁盘未挂载时不递归创建，以免写入系统盘。
  const directory = join(workspaceFilesRoot, String(userId));
  try { await mkdir(directory, {mode: 0o700}); }
  catch (error) { if (error.code !== 'EEXIST') fail(503, '个人文件盘暂时不可用。'); }
  return directory;
}

async function prepareUserWorkspace(user) {
  if (!personalWorkspacesEnabled) fail(404, '个人工作区未启用。');
  const { id: userId } = user;
  // 为升级前已登录的团队成员与北理学习队员补建个人工作台，归属始终取自已验证的会话。
  if (user.bitLearner) {
    db.prepare("INSERT OR IGNORE INTO personal_workspaces(user_id,open_id,tenant_key,created_at) VALUES(?,?,'bit-learner',?)")
      .run(userId, `bit-learner:${userId}`, now());
  } else {
    db.prepare('INSERT OR IGNORE INTO personal_workspaces(user_id,open_id,tenant_key,created_at) SELECT user_id,open_id,tenant_key,? FROM feishu_identities WHERE user_id=?').run(now(), userId);
  }
  const workspace = db.prepare('SELECT created_at AS created FROM personal_workspaces WHERE user_id=?').get(userId);
  if (!workspace) fail(403, '请先用飞书身份登录。');
  const directory = await ownerDirectory(userId);
  return { userId, workspace, directory };
}

function listWorkspaceFiles(userId, workspace) {
  const files = db.prepare('SELECT object_id AS id,path,size,updated_at AS updated FROM workspace_files WHERE user_id=? ORDER BY path').all(userId);
  return { ...workspace, files };
}

async function openWorkspaceFile(userId, directory, fileId) {
  if (typeof fileId !== 'string' || !/^[a-f0-9-]{36}$/.test(fileId)) {
    fail(404, '找不到此工作台资源。');
  }
  const file = db.prepare('SELECT path,size FROM workspace_files WHERE user_id=? AND object_id=?').get(userId, fileId);
  if (!file) fail(404, '找不到该文件。');
  let handle;
  try { handle = await open(join(directory, fileId), 'r'); }
  catch (error) { if (error.code === 'ENOENT') fail(404, '存储中找不到该文件。'); throw error; }
  return { file, handle };
}

function decodeUtf8TextOrNull(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return null;
  }
}

async function storeWorkspaceObject({
  userId,
  directory,
  path,
  ifMatch = '',
  allowUnquotedIfMatch = false,
  expectedLength = null,
  writeTemp,
}) {
  const lookup = db.prepare('SELECT object_id FROM workspace_files WHERE user_id=? AND path=?');
  const prior = lookup.get(userId, path)?.object_id;
  const tag = typeof ifMatch === 'string' ? ifMatch : String(ifMatch || '');
  const casMatches = prior
    ? (tag === '"' + prior + '"' || (allowUnquotedIfMatch && tag === prior))
    : !tag;
  if (!casMatches) {
    fail(409, '文件列表已变更，请刷新后重试。');
  }
  if (expectedLength !== null && expectedLength > maxLfsBytes) {
    fail(413, '文件超过本站单文件大小限制。');
  }
  const id = randomUUID();
  const object = join(directory, id);
  const temp = object + '.part';
  let renamed = false;
  let recorded = false;
  try {
    const size = await writeTemp(temp);
    await rename(temp, object);
    renamed = true;
    // 每个版本使用独立文件。索引写入成功后才回收旧版本，并发上传不会覆盖较新的版本。
    const updated = now();
    const result = prior
      ? db.prepare('UPDATE workspace_files SET object_id=?, size=?, updated_at=? WHERE user_id=? AND path=? AND object_id=?').run(id, size, updated, userId, path, prior)
      : db.prepare('INSERT INTO workspace_files(user_id,path,object_id,size,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,path) DO NOTHING').run(userId, path, id, size, updated);
    if (!result.changes) fail(409, '文件已在其他页面更新，请刷新后重试。');
    recorded = true;
    if (prior) await rm(join(directory, prior), {force: true}).catch(() => {});
    return { record: {id, path, size, updated}, existed: Boolean(prior) };
  } finally {
    if (!recorded) await rm(renamed ? object : temp, {force: true}).catch(() => {});
  }
}

async function upload(req, res, userId, directory, path) {
  const length = Number(req.headers['content-length']);
  const { record, existed } = await storeWorkspaceObject({
    userId,
    directory,
    path,
    ifMatch: req.headers['if-match'] || '',
    allowUnquotedIfMatch: false,
    expectedLength: length,
    async writeTemp(temp) {
      let size = 0;
      async function* chunks() {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxLfsBytes) fail(413, '文件超过本站单文件大小限制。');
          yield chunk;
        }
      }
      await pipeline(Readable.from(chunks()), createWriteStream(temp, {flags: 'wx', mode: 0o600}));
      if (!req.complete || (Number.isFinite(length) && length !== size)) fail(400, '文件上传不完整，请重试。');
      return size;
    },
  });
  return json(res, record, existed ? 200 : 201);
}

export const workbenchService = {
  async list(user) {
    assertWorkbenchServiceUser(user);
    const { userId, workspace } = await prepareUserWorkspace(user);
    return listWorkspaceFiles(userId, workspace);
  },
  async readFile(user, fileId, options = {}) {
    assertWorkbenchServiceUser(user);
    const { maxBytes = DEFAULT_READ_MAX_BYTES } = options ?? {};
    const { userId, directory } = await prepareUserWorkspace(user);
    const { file, handle } = await openWorkspaceFile(userId, directory, fileId);
    try {
      if (file.size > maxBytes) fail(413, '文件体积超过读取上限。');
      const info = await handle.stat();
      if (info.size > maxBytes) fail(413, '文件体积超过读取上限。');
      const bytes = await handle.readFile();
      if (bytes.byteLength > maxBytes) fail(413, '文件体积超过读取上限。');
      const text = decodeUtf8TextOrNull(bytes);
      if (text !== null) {
        return { contentType: 'application/octet-stream', sizeBytes: bytes.byteLength, text };
      }
      return { contentType: 'application/octet-stream', sizeBytes: bytes.byteLength, base64: bytes.toString('base64') };
    } finally {
      await handle.close();
    }
  },
  async writeFile(user, input) {
    assertWorkbenchServiceUser(user);
    const { userId, directory } = await prepareUserWorkspace(user);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail(400, '请求格式无效。');
    }
    const { path: rawPath, content, ifMatch = '' } = input;
    const normalizedPath = filePath(rawPath);
    const bytes = Buffer.isBuffer(content)
      ? content
      : content instanceof Uint8Array
        ? Buffer.from(content.buffer, content.byteOffset, content.byteLength)
        : null;
    if (!bytes) fail(400, '文件内容格式无效。');
    const { record } = await storeWorkspaceObject({
      userId,
      directory,
      path: normalizedPath,
      ifMatch,
      allowUnquotedIfMatch: true,
      expectedLength: bytes.byteLength,
      async writeTemp(temp) {
        await writeDiskFile(temp, bytes, { flag: 'wx', mode: 0o600 });
        return bytes.byteLength;
      },
    });
    return record;
  },
};

export async function workbenchApi(req, res, pathname, params) {
  if (!personalWorkspacesEnabled) fail(404, '个人工作区未启用。');
  const auth = authenticate(req, {includePersonal: true});
  if (!auth || (auth.token && !auth.mcp)) fail(401, '请先登录自己的飞书账号。');
  if (req.method !== 'GET') requireOrigin(req);
  if (req.headers['x-gitpolar-workspace'] && req.headers['x-gitpolar-workspace'] !== String(auth.user.id)) fail(409, '登录账号已切换，请重新打开工作台。');
  const { userId, workspace, directory } = await prepareUserWorkspace(auth.user);
  if (pathname === '/api/workbench' && req.method === 'GET') {
    return json(res, listWorkspaceFiles(userId, workspace));
  }
  if (pathname === '/api/workbench/files' && req.method === 'PUT') {
    return upload(req, res, userId, directory, filePath(params.get('path')));
  }
  const match = pathname.match(/^\/api\/workbench\/files\/([a-f0-9-]{36})$/);
  if (!match || req.method !== 'GET') fail(404, '找不到此工作台资源。');
  const { file, handle } = await openWorkspaceFile(userId, directory, match[1]);
  try {
    res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Length': file.size,
      'Content-Disposition': contentDisposition('attachment', basename(file.path), 'file')});
    await pipeline(handle.createReadStream({autoClose: false}), res);
  } finally { await handle.close(); }
}
