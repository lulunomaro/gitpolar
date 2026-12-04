import { createHash, randomUUID } from 'node:crypto';
import { db } from './store.mjs';
import { fail, json } from './auth.mjs';
import { canWriteRepository, git } from './git.mjs';
import { seed, exportDocx, blankDocumentBytes, mergeUpdates, decodeUpdate } from './office-engine.bundle.mjs';

// A version is acknowledged only after its increment and delta are committed together.
// The binary draft belongs to one exact branch/path. A Git commit is a separate checkpoint.
db.exec(`CREATE TABLE IF NOT EXISTS office_rooms (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  branch TEXT NOT NULL, path TEXT NOT NULL, base TEXT NOT NULL, blob TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0, committed INTEGER NOT NULL DEFAULT 0,
  snapshot_version INTEGER NOT NULL DEFAULT 0, snapshot BLOB NOT NULL, UNIQUE(repo_id,branch,path));
  CREATE TABLE IF NOT EXISTS office_deltas (
  room TEXT NOT NULL REFERENCES office_rooms(id) ON DELETE CASCADE, version INTEGER NOT NULL,
  digest TEXT NOT NULL, bytes BLOB, PRIMARY KEY(room,version), UNIQUE(room,digest));`);
const meta = `id,repo_id,branch,path,base,blob,version,committed,snapshot_version`;
const find = db.prepare(`SELECT ${meta} FROM office_rooms WHERE repo_id=? AND branch=? AND path=?`);
const byId = db.prepare(`SELECT ${meta} FROM office_rooms WHERE id=?`);
const presence = new Map();
const colors = ['#3366cc', '#9d4caa', '#17836c', '#b05b24', '#8d579d', '#426a98'];
const maxState = 96 * 1024 * 1024;
const at = (room, after) => {
  const parts = [];
  if (after < room.snapshot_version || after === -1) {
    parts.push(db.prepare('SELECT snapshot FROM office_rooms WHERE id=?').get(room.id).snapshot);
    after = room.snapshot_version;
  }
  for (const row of db
    .prepare(
      'SELECT bytes FROM office_deltas WHERE room=? AND version>? AND bytes IS NOT NULL ORDER BY version',
    )
    .all(room.id, after))
    parts.push(row.bytes);
  return parts.length ? Buffer.from(mergeUpdates(parts)) : null;
};
function headers(res, room) {
  for (const key of ['id', 'version', 'committed', 'base']) res.setHeader('X-Office-' + key, room[key]);
}
function lockOwner(repo, path) {
  return db.prepare('SELECT owner_id FROM locks WHERE repo_id=? AND path=?').get(repo.id, path)?.owner_id;
}
function canWrite(repo, user, owner) {
  return repo.kind !== 'album' && canWriteRepository(repo, user) && (owner == null || owner === user.id);
}
async function openRoom(res, repo, user, branch, path, tools) {
  if ((await git(null, ['check-ref-format', 'refs/heads/' + branch], { result: true })).code)
    fail(400, '分支名称无效。');
  const head = (
    await git(repo.name, ['show-ref', '--verify', '--hash', 'refs/heads/' + branch], { allowFailure: true })
  ).trim();
  if (!head) fail(404, '找不到此分支。');
  const source = await tools.source(repo, head, path, tools.limit);
  let room = find.get(repo.id, branch, path);
  if (!room || (room.blob !== source.file.oid && room.committed === room.version)) {
    const state = seed(await source.bytes());
    if (state.length > maxState) fail(413, '这份文档超过协作空间上限。');
    // Another opener or writer may have won while Git was reading. Never replace its dirty draft.
    const expected = room;
    room = find.get(repo.id, branch, path);
    if (
      !room ||
      (room.id === expected?.id &&
        room.base === expected.base &&
        room.committed === room.version &&
        room.blob !== source.file.oid)
    ) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (room) db.prepare('DELETE FROM office_rooms WHERE id=?').run(room.id);
        db.prepare(
          'INSERT INTO office_rooms(id,repo_id,branch,path,base,blob,snapshot) VALUES(?,?,?,?,?,?,?)',
        ).run(randomUUID(), repo.id, branch, path, head, source.file.oid, state);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      room = find.get(repo.id, branch, path);
    }
  }
  headers(res, room);
  res.setHeader('X-Office-Write', canWrite(repo, user, lockOwner(repo, path)) ? '1' : '0');
  res.setHeader('X-Office-Diverged', room.blob === source.file.oid ? '0' : '1');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.end(at(room, -1));
}
function selected(value) {
  if (!value || value.length > 420) return null;
  try {
    const { anchor, head, kind } = JSON.parse(value);
    const endpoint = (a) =>
      a &&
      /^[A-F0-9]{8}$/i.test(a.paragraphId) &&
      Number.isSafeInteger(a.offset) &&
      a.offset >= 0 &&
      a.offset < 10000000;
    if (endpoint(anchor) && endpoint(head))
      return {
        anchor: { paragraphId: anchor.paragraphId, offset: anchor.offset },
        head: { paragraphId: head.paragraphId, offset: head.offset },
        ...(kind === 'cells' ? { kind } : {}),
      };
  } catch {}
  return null;
}
function members(room, user, params) {
  const peer = params.get('peer');
  if (!/^\d{1,10}$/.test(peer || '')) fail(400, '协作连接标识无效。');
  const actorId = String(user.id),
    key = actorId + ':' + peer;
  const live = presence.get(room.id) || new Map();
  presence.set(room.id, live);
  live.set(key, {
    key,
    user: { actorId, name: user.name || user.username, color: colors[Number(user.id) % colors.length] },
    selection: selected(params.get('selection')),
    seen: Date.now(),
  });
  return [...live.values()]
    .filter((p) => p.seen > Date.now() - 25000)
    .slice(-64)
    .map(({ key, user, selection }) => ({ key, user, selection }));
}
setInterval(() => {
  for (const [id, peers] of presence) {
    for (const [key, p] of peers) if (p.seen < Date.now() - 25000) peers.delete(key);
    if (!peers.size) presence.delete(id);
  }
}, 20000).unref();
async function append(req, repo, user, room) {
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 48 * 1024 * 1024) fail(413, '单次修改过大。');
    chunks.push(part);
  }
  const bytes = Buffer.concat(chunks),
    digest = createHash('sha256').update(bytes).digest('hex');
  // Recheck after reading the body. A lock, new epoch or another update can have arrived.
  room = byId.get(room.id);
  if (!room) fail(409, '此草稿已换为新的 Git 版本，请下载本机副本后重新打开。');
  if (!canWrite(repo, user, lockOwner(repo, room.path))) fail(403, '文档为只读或已由其他成员锁定。');
  if (db.prepare('SELECT 1 FROM office_deltas WHERE room=? AND digest=?').get(room.id, digest)) return room;
  try {
    decodeUpdate(bytes);
  } catch {
    fail(422, '无法读取协作修改。');
  }
  const version = room.version + 1;
  const usage = db
    .prepare(
      'SELECT length(snapshot) + COALESCE((SELECT sum(length(bytes)) FROM office_deltas WHERE room=? AND version>?),0) AS n FROM office_rooms WHERE id=?',
    )
    .get(room.id, room.snapshot_version, room.id).n;
  const compact = version - room.snapshot_version >= 64 || usage + size > maxState;
  const snapshot = compact ? mergeUpdates([at(room, -1), bytes]) : null;
  if (snapshot && snapshot.length > maxState) fail(413, '文档超过协作空间上限。');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO office_deltas(room,version,digest,bytes) VALUES(?,?,?,?)').run(
      room.id,
      version,
      digest,
      bytes,
    );
    db.prepare('UPDATE office_rooms SET version=? WHERE id=?').run(version, room.id);
    if (snapshot) {
      db.prepare('UPDATE office_rooms SET snapshot_version=?,snapshot=? WHERE id=?').run(
        version,
        snapshot,
        room.id,
      );
      db.prepare('UPDATE office_deltas SET bytes=NULL WHERE room=? AND version>?').run(
        room.id,
        room.snapshot_version,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return byId.get(room.id);
}
const committing = new Set();
async function checkpoint(req, res, repo, user, room, params, tools) {
  if (committing.has(room.id)) fail(409, '队友正在提交，请稍后重试。');
  if (!canWrite(repo, user, lockOwner(repo, room.path))) fail(403, '当前文档为只读。');
  const message = params.get('message')?.trim();
  if (!message || message.length > 240) fail(400, '请填写提交说明，最多 240 个字。');
  if (room.version === room.committed)
    return json(res, { oid: room.base, version: room.version, unchanged: true });
  committing.add(room.id);
  try {
    const bytes = Buffer.from(exportDocx(at(room, -1)));
    const result = await tools.save(
      req,
      repo,
      user,
      new URLSearchParams({ base: room.base, branch: room.branch, message }),
      room.path,
      bytes,
    );
    const blob = (
      await git(repo.name, ['rev-parse', '--verify', '--end-of-options', result.oid + ':' + room.path])
    ).trim();
    db.prepare('UPDATE office_rooms SET base=?,blob=?,committed=? WHERE id=?').run(
      result.oid,
      blob,
      room.version,
      room.id,
    );
    if (!result.unchanged) await tools.publish(room.branch, result.oid);
    return json(res, { ...result, version: room.version });
  } finally {
    committing.delete(room.id);
  }
}
export async function collaborationApi(req, res, repo, user, action, params, path, tools) {
  const branch = params.get('branch');
  if (
    !branch ||
    branch.length > 255 ||
    branch.startsWith('-') ||
    branch.includes('\0') ||
    !/\.docx$/i.test(path) ||
    path.length > 500
  )
    fail(400, '请选择分支上的 Word 文档。');
  if (action === 'office/create' && req.method === 'POST') {
    const result = await tools.save(
      req,
      repo,
      user,
      new URLSearchParams({
        branch,
        base: params.get('base'),
        new: '1',
        message: '新建 ' + path.split('/').at(-1),
      }),
      path,
      Buffer.from(blankDocumentBytes()),
    );
    await tools.publish(branch, result.oid);
    return json(res, result, 201);
  }
  if (action === 'office/room' && req.method === 'GET') return openRoom(res, repo, user, branch, path, tools);
  const room = find.get(repo.id, branch, path);
  if (!room || room.id !== params.get('room'))
    fail(409, '此协作文档已有新的 Git 版本，请下载本机副本后重新打开。');
  if (action === 'office/checkpoint' && req.method === 'POST')
    return checkpoint(req, res, repo, user, room, params, tools);
  if (action === 'office/changes' && req.method === 'PUT') {
    const saved = await append(req, repo, user, room);
    return json(res, { version: saved.version });
  }
  if (action === 'office/changes' && req.method === 'GET') {
    const since = Number(params.get('since'));
    if (!Number.isSafeInteger(since) || since < 0 || since > room.version) fail(400, '草稿版本无效。');
    const delta = since === room.version ? null : at(room, since);
    return json(res, {
      version: room.version,
      committed: room.committed,
      base: room.base,
      writable: canWrite(repo, user, lockOwner(repo, path)),
      members: members(room, user, params),
      update: delta?.toString('base64'),
    });
  }
  fail(405, '此协作操作不支持该请求。');
}
