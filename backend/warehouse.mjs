import { activeLine } from './procurement-quotes.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { procurementRoot } from './config.mjs';
import { fail, json } from './auth.mjs';
import { db, getUser, now } from './store.mjs';
import { isProjectManagerDuty } from './org-duties.mjs';
import { account, canManageWarehouse, isCainiaoManager, isChief, isCncManager, logEvent, myRoles, procurementNavigation, transaction } from './procurement.mjs';
import { procurementMembership } from './procurement-roster.mjs';
import { attachLogisticsToWarehousePending } from './procurement-logistics.mjs';
import { cleanAiPhoto, recognizeWarehousePhoto, warehouseAiInfo } from './warehouse-ai.mjs';
import {
  autoReceiveReadyJobs, configureWarehouseAiJobs, deleteWarehouseAiJob, enqueueWarehouseAiJob, listWarehouseAiJobs,
  photoForWarehouseAiJob, retryWarehouseAiJob, submitWarehouseAiJob,
} from './warehouse-ai-jobs.mjs';

const photoDirectory = join(procurementRoot, 'receipt-photos');
const thumbDirectory = join(procurementRoot, 'thumbs');
const photoLimit = 16 * 1024 * 1024;
const convertPhoto = promisify(execFile);
const photoScript = process.env.GITPOLAR_WAREHOUSE_PHOTO_SCRIPT || fileURLToPath(new URL('../scripts/warehouse-photo.py', import.meta.url));

// 凭证照片顺序存放在机械盘目录，数据库只保存小体积索引与流水状态（表定义已由 ./procurement.mjs 权威声明）。

function migrateLegacyReceiptPhotos() {
  if (!db.prepare('SELECT 1 FROM warehouse_photos LIMIT 1').get()) return;
  mkdirSync(photoDirectory, { recursive: true });
  while (true) {
    const batch = db.prepare('SELECT receipt_id,jpeg FROM warehouse_photos LIMIT 32').all();
    if (!batch.length) break;
    for (const row of batch) {
      const finalPath = join(photoDirectory, row.receipt_id + '.jpg');
      const tempPath = `${finalPath}.tmp-${process.pid}`;
      const fd = openSync(tempPath, 'w', 0o600);
      try { writeSync(fd, row.jpeg); fsyncSync(fd); } finally { closeSync(fd); }
      try { renameSync(tempPath, finalPath); } catch (error) { try { unlinkSync(tempPath); } catch {} throw error; }
      transaction(() => {
        db.prepare('INSERT OR IGNORE INTO warehouse_photo_files(receipt_id) VALUES(?)').run(row.receipt_id);
        db.prepare('DELETE FROM warehouse_photos WHERE receipt_id=?').run(row.receipt_id);
      });
    }
  }
}
migrateLegacyReceiptPhotos();

const lineFields = `i.id,i.request_id AS requestId,i.kind,i.name,i.spec,i.note,i.unit,i.quantity,i.vendor,i.material,i.process,
  CASE WHEN json_valid(i.meta) THEN json_extract(i.meta,'$.lcscCode') END AS lcscCode,
  (SELECT im.file_id FROM pc_item_images im WHERE im.item_id=i.id ORDER BY im.ordinal LIMIT 1) AS referenceImageId,
  i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,f.dimensions AS fileDimensions,
  pc_category(i.category,i.kind,i.process) AS category,r.title AS requestTitle,r.notes AS requestNotes,r.request_kind AS requestKind,r.team_id AS teamId,t.name AS teamName,
  COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName`;
const pendingFrom = `FROM pc_items i JOIN pc_requests r ON r.id=i.request_id JOIN pc_teams t ON t.id=r.team_id
  JOIN users u ON u.id=r.applicant_id
  LEFT JOIN pc_files f ON f.id=i.file_id
  WHERE r.trashed_at IS NULL AND ((r.request_kind<>'cnc' AND r.state IN ('ordered','received')) OR (r.request_kind='cnc' AND r.state='received')) AND ${activeLine} AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.item_id=i.id)`;

function pendingLines(user, teamId = '') {
  const pending = db.prepare(`SELECT ${lineFields},COALESCE((SELECT MAX(e.created_at) FROM pc_events e
    WHERE e.request_id=r.id AND e.action IN ('order','chiefApprove','cncComplete')),r.updated_at) AS approvedAt
    ${pendingFrom} ORDER BY approvedAt,r.id,i.ordinal`).all();
  const leadTeamIds = db.prepare('SELECT team_id FROM pc_effective_team_leads WHERE user_id=? ORDER BY team_id')
    .all(user.id).map(row => row.team_id);
  const leadSet = new Set(leadTeamIds);
  attachLogisticsToWarehousePending(pending, user, {
    isChiefUser: isChief(user),
    isCainiaoUser: isCainiaoManager(user),
    leadTeamIds: leadSet,
  });
  const rows = pending.filter(row => teamId === '__lead__' ? leadSet.has(row.teamId) : !teamId || row.teamId === teamId);
  return {pending:rows, leadTeamIds, leadSet};
}

function recentReceivedLines(user, teamId = '', limit = 160) {
  const safeLimit = Math.max(1, Math.min(300, Math.trunc(Number(limit) || 160)));
  const leadTeamIds = user?.id
    ? db.prepare('SELECT team_id FROM pc_effective_team_leads WHERE user_id=? ORDER BY team_id').all(user.id).map(row => row.team_id)
    : [];
  const leadSet = new Set(leadTeamIds);
  const raw = db.prepare(`SELECT s.id AS receiptId,s.item_id AS itemId,s.item_id AS id,s.request_id AS requestId,
    i.kind,s.item_name AS name,s.spec,s.quantity,s.unit,i.vendor,
    CASE WHEN json_valid(i.meta) THEN json_extract(i.meta,'$.lcscCode') END AS lcscCode,
    i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,f.dimensions AS fileDimensions,
    pc_category(i.category,i.kind,i.process) AS category,r.title AS requestTitle,r.tracking_number AS requestTracking,
    r.team_id AS teamId,t.name AS teamName,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
    s.location,s.actor_name AS actorName,s.created_at AS receivedAt,
    (p.receipt_id IS NOT NULL OR pf.receipt_id IS NOT NULL) AS hasPhoto
    FROM pc_stock_receipts s
    JOIN pc_items i ON i.id=s.item_id
    JOIN pc_requests r ON r.id=s.request_id
    JOIN pc_teams t ON t.id=r.team_id
    JOIN users u ON u.id=r.applicant_id
    LEFT JOIN pc_files f ON f.id=i.file_id
    LEFT JOIN warehouse_photos p ON p.receipt_id=s.id
    LEFT JOIN warehouse_photo_files pf ON pf.receipt_id=s.id
    WHERE r.trashed_at IS NULL
    ORDER BY s.created_at DESC,s.rowid DESC
    LIMIT ?`).all(safeLimit);
  const rows = raw.filter(row => teamId === '__lead__' ? leadSet.has(row.teamId) : !teamId || row.teamId === teamId);
  if (!rows.length) return [];
  const reqIds = [...new Set(rows.map(row => row.requestId).filter(Boolean))];
  const trackingMap = new Map();
  if (reqIds.length) {
    const placeholders = reqIds.map(() => '?').join(',');
    const parcels = db.prepare(`SELECT request_id AS requestId, tracking_number AS trackingNumber FROM pc_parcels WHERE request_id IN (${placeholders}) AND tracking_number<>''`).all(...reqIds);
    for (const p of parcels) {
      if (!trackingMap.has(p.requestId)) trackingMap.set(p.requestId, new Set());
      trackingMap.get(p.requestId).add(String(p.trackingNumber).trim());
    }
  }
  return rows.map(({ requestTracking, ...row }) => {
    const nums = new Set(trackingMap.get(row.requestId) || []);
    if (requestTracking && String(requestTracking).trim()) nums.add(String(requestTracking).trim());
    return {
      ...row,
      hasThumb: Boolean(row.hasThumb),
      hasPhoto: Boolean(row.hasPhoto),
      trackingNumbers: [...nums],
    };
  });
}

function warehouseLists(user) {
  const {pending, leadTeamIds, leadSet} = pendingLines(user);
  const queueCounts = listWarehouseAiJobs(user.id).counts;
  const isStorekeeper = Boolean(db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(user.id));
  const isCncUser = isCncManager(user);
  const globalViewer = isProjectManagerDuty(user) || isChief(user) || isCainiaoManager(user);
  const received = db.prepare(`SELECT s.id,s.item_id AS itemId,s.request_id AS requestId,s.item_name AS name,
    s.spec,i.note,s.quantity,s.unit,s.location,s.actor_id AS actorId,s.actor_name AS actorName,s.created_at AS receivedAt,
    r.title AS requestTitle,r.notes AS requestNotes,r.request_kind AS requestKind,r.applicant_id AS applicantId,r.state AS requestState,
    r.team_id AS teamId,t.name AS teamName,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
    pc_category(i.category,i.kind,i.process) AS category,(p.receipt_id IS NOT NULL OR f.receipt_id IS NOT NULL) AS hasPhoto
    FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id JOIN pc_requests r ON r.id=s.request_id
    JOIN pc_teams t ON t.id=r.team_id JOIN users u ON u.id=r.applicant_id
    LEFT JOIN warehouse_photos p ON p.receipt_id=s.id
    LEFT JOIN warehouse_photo_files f ON f.receipt_id=s.id
    ORDER BY s.created_at DESC,s.rowid DESC`).all().map(({applicantId, requestState, ...row}) => ({
      ...row,
      requestKind: row.requestKind || 'procurement',
      canOpenRequest: Boolean(
        globalViewer ||
        (isCncUser && row.requestKind === 'cnc') ||
        applicantId === user.id ||
        leadSet.has(row.teamId) ||
        (isStorekeeper && ['approved','ordered','received','stocked'].includes(requestState))
      ),
    }));
  const teams = db.prepare("SELECT id,name FROM pc_teams WHERE id<>'' ORDER BY name,id").all();
  return {
    pending, received, teams, leadTeamIds,
    canSeeInventory:!user.personalOnly || canManageWarehouse(user),
    aiRecognize: {...warehouseAiInfo(), queueCounts},
    aiQueueCounts: queueCounts,
    procurement:procurementNavigation(user)
  };
}

function pendingItem(id) {
  const item = db.prepare(`SELECT ${lineFields} ${pendingFrom} AND i.id=?`).get(id);
  if (item) return item;
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE item_id=?').get(id)) fail(409,'这项物料已经入库。');
  fail(404,'没有这项待入库物料。');
}

async function readPhotoBytes(req) {
  if (Number(req.headers['content-length']) > photoLimit) fail(413,'每张入库照片最多 16 MiB。');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > photoLimit) fail(413,'每张入库照片最多 16 MiB。');
    chunks.push(chunk);
  }
  if (!size) fail(400,'请上传照片或使用手机拍照。');
  return Buffer.concat(chunks,size);
}

async function convertPhotoBytes(bytes) {
  const python = process.env.GITPOLAR_ALBUM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const conversion = convertPhoto(python,[photoScript],{encoding:'buffer',windowsHide:true,timeout:30000,maxBuffer:photoLimit});
  // 解码进程提前退出时，由下方的进程结果统一报告原因。
  conversion.child.stdin.on('error', () => {});
  conversion.child.stdin.end(bytes);
  try {
    return (await conversion).stdout;
  } catch (error) {
    if (error.code === 'ENOENT' || String(error.stderr).includes("No module named 'PIL'"))
      fail(503,'照片处理服务暂不可用，请稍后重试。');
    fail(422,'无法读取照片，请选择有效的 JPEG、PNG 或 WebP 图片。');
  }
}

async function readPhoto(req) {
  return convertPhotoBytes(await readPhotoBytes(req));
}

function receiveItem(user, itemId, location, id, eventPrefix = '') {
  // 先写照片文件，库存、照片索引和凭证再用同一个数据库事务提交。
  const item = pendingItem(itemId);
  const at = now();
  db.prepare(`INSERT INTO pc_stock_receipts(id,request_id,item_id,kind,item_name,spec,unit,quantity,location,
    actor_id,actor_name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,item.requestId,item.id,item.kind,item.name,item.spec,item.unit,item.quantity,location,user.id,user.name || user.username,at);
  db.prepare('INSERT INTO warehouse_photo_files(receipt_id) VALUES(?)').run(id);
  const balance = db.prepare(`INSERT INTO pc_inventory(id,kind,name,spec,unit,location,quantity,updated_at,category)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(kind,name,spec,unit,location,category) DO UPDATE SET
    quantity=pc_inventory.quantity+excluded.quantity,updated_at=excluded.updated_at
    WHERE pc_inventory.quantity<=9007199254740991-excluded.quantity`)
    .run(randomUUID(),item.kind,item.name,item.spec,item.unit,location,item.quantity,at,item.category);
  if (!balance.changes) fail(409,'入库后将超过该物料的库存数量上限。');
  logEvent(item.requestId,'stockItem',user,`${eventPrefix}${item.name} · ${item.quantity} ${item.unit}`,false,at);
  const remaining = db.prepare(`SELECT 1 ${pendingFrom} AND r.id=? LIMIT 1`).get(item.requestId);
  if (!remaining) {
    db.prepare("UPDATE pc_requests SET state='stocked',updated_at=? WHERE id=?").run(at,item.requestId);
    logEvent(item.requestId,'stock',user,'整单物料已入库',false,at);
  }
  return {receiptId:id,itemId,receivedAt:at};
}

async function servePendingThumb(res, itemId) {
  const item = pendingItem(itemId);
  if (!item.hasThumb || !/^[\w-]+$/.test(item.fileId || '')) fail(404,'这项物料没有可用的 CAD 缩略图。');
  let handle;
  try { handle = await open(join(thumbDirectory, `${item.fileId}.png`), 'r'); }
  catch (error) { if (error.code === 'ENOENT') fail(404,'这项物料没有可用的 CAD 缩略图。'); throw error; }
  try {
    const info = await handle.stat();
    res.writeHead(200,{'Content-Type':'image/png','Content-Length':info.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    return await pipeline(handle.createReadStream({autoClose:false}),res);
  } finally { await handle.close(); }
}

async function storeReceipt(req,user,itemId,location,photo,trustedActor = null,eventPrefix = '') {
  const id = randomUUID();
  const path = join(photoDirectory, id + '.jpg');
  await mkdir(photoDirectory, {recursive:true});
  const file = await open(path, 'wx', 0o600);
  let result;
  try {
    try {
      await file.writeFile(photo);
      await file.sync();
    } finally { await file.close(); }
    result = transaction(() => {
      if (trustedActor && !getUser(user.id)) fail(403,'登录账号已失效。');
      const actor = trustedActor || account(req);
      if (actor.id !== user.id) fail(403,'登录账号已变更，请重新入库。');
      return receiveItem(actor,itemId,location,id,eventPrefix);
    });
  } catch (error) {
    await rm(path, {force:true});
    throw error;
  }
  return result;
}

async function batchReceive(user, req, itemIds, location, suppliedPhoto = null, trustedActor = null, eventPrefix = '') {
  const photo = suppliedPhoto || await readPhoto(req);
  const received = [], skipped = [];
  for (const itemId of [...new Set(itemIds)]) {
    try {
      pendingItem(itemId);
      received.push(await storeReceipt(req,user,itemId,location,photo,trustedActor,eventPrefix));
    } catch (error) {
      if (![404,409].includes(error.status)) throw error;
      skipped.push({itemId,reason:error.message});
    }
  }
  return {received,skipped};
}

configureWarehouseAiJobs({
  getPending: async (userId, teamId) => pendingLines(getUser(userId), teamId || '').pending,
  getReceived: async (userId, teamId) => recentReceivedLines(getUser(userId), teamId || ''),
  batchReceive,
  autoReceiveJob: async (userId, itemIds, location, jpeg) => {
    const actor = getUser(userId);
    if (!actor) fail(403,'登录账号已失效。');
    const membership = await procurementMembership(actor);
    return batchReceive(actor, null, itemIds, location, jpeg, { ...actor, membership }, 'AI 自动入库 · ');
  },
});

function parseBatchItemIds(itemIds) {
  let rawIds;
  if (Array.isArray(itemIds)) {
    if (itemIds.some(value => typeof value !== 'string')) fail(400,'请提供 1 至 50 个有效物料 ID。');
    rawIds = itemIds.map(value => value.trim());
  } else if (typeof itemIds === 'string') {
    rawIds = itemIds.split(',').map(value => value.trim()).filter(Boolean);
  } else {
    fail(400,'请提供 1 至 50 个有效物料 ID。');
  }
  if (!rawIds.length || rawIds.length > 50 || rawIds.some(value => !/^[\w-]+$/.test(value))) {
    fail(400,'请提供 1 至 50 个有效物料 ID。');
  }
  return rawIds;
}

function parseReceiveLocation(location = '') {
  if (location === null || location === undefined) return '';
  if (typeof location !== 'string') fail(400,'库位最多 160 字。');
  const trimmed = location.trim();
  if (trimmed.length > 160 || trimmed.includes('\0')) fail(400,'库位最多 160 字。');
  return trimmed;
}

function normalizePhotoInput(photo) {
  if (photo === null || photo === undefined) fail(400,'请上传照片或使用手机拍照。');
  let bytes;
  if (Buffer.isBuffer(photo)) {
    bytes = photo;
  } else if (photo instanceof Uint8Array) {
    bytes = Buffer.from(photo.buffer, photo.byteOffset, photo.byteLength);
  } else if (typeof photo === 'string') {
    const trimmed = photo.trim();
    if (!trimmed) fail(400,'请上传照片或使用手机拍照。');
    const rawBase64 = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(rawBase64)) {
      fail(422,'无法读取照片，请选择有效的 JPEG、PNG 或 WebP 图片。');
    }
    bytes = Buffer.from(rawBase64, 'base64');
  } else {
    fail(422,'无法读取照片，请选择有效的 JPEG、PNG 或 WebP 图片。');
  }
  if (!bytes.length) fail(400,'请上传照片或使用手机拍照。');
  if (bytes.length > photoLimit) fail(413,'每张入库照片最多 16 MiB。');
  return bytes;
}

async function resolveWarehouseActor(user) {
  if (!user || typeof user !== 'object' || !user.id) fail(401,'请先登录。');
  const stored = getUser(user.id);
  if (!stored) fail(401,'登录账号已失效。');
  if (stored.disabled || user.disabled) fail(403,'账号已停用。');
  if (stored.agency || user.agency || stored.role === 'agency' || user.role === 'agency') {
    fail(403,'外协账号无权访问仓库入库。');
  }
  const signed = {
    ...stored,
    ...user,
    id: stored.id,
    username: stored.username,
    name: stored.name || stored.displayName || stored.display_name || user.name || stored.username,
    personalOnly: Boolean(stored.personalOnly || user.personalOnly),
    superAdmin: Boolean(stored.superAdmin || user.superAdmin),
  };
  const membership = await procurementMembership(signed);
  return { ...signed, membership };
}

export const warehouseService = Object.freeze({
  async list(user) {
    const actor = await resolveWarehouseActor(user);
    return transaction(() => warehouseLists(actor), false);
  },
  async batchReceive(user, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail(400,'请提交 JSON 对象。');
    const { itemIds, location = '', photo = null } = options;
    const actor = await resolveWarehouseActor(user);
    const rawIds = parseBatchItemIds(itemIds);
    const cleanLocation = parseReceiveLocation(location);
    const jpeg = await convertPhotoBytes(normalizePhotoInput(photo));
    return batchReceive(actor, null, rawIds, cleanLocation, jpeg, actor);
  },
});

export async function receivingApi(req,res,path,params) {
  // 只读路径不触发飞书车组同步或令牌使用时间更新。
  const thumb = /^\/api\/warehouse\/pending\/([\w-]+)\/thumb$/.exec(path);
  if (thumb && req.method === 'GET') {
    account(req,{recordUsage:false});
    return servePendingThumb(res, thumb[1]);
  }
  if (path === '/api/warehouse/ai-recognize' && req.method === 'POST') {
    const user = account(req,{recordUsage:false});
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const result = await recognizeWarehousePhoto({
      userId:user.id, mode:params.get('mode'), signal:controller.signal,
      photo:() => readPhotoBytes(req),
      pending:() => pendingLines(user, (params.get('teamId') || '').trim()).pending,
      received:() => recentReceivedLines(user, (params.get('teamId') || '').trim()),
    });
    if (res.destroyed) return;
    if (result.status) { if (!req.complete) req.resume(); return json(res,{error:result.error, ...(result.code ? {code:result.code} : {})},result.status); }
    return json(res,result);
  }
  if (path === '/api/warehouse/ai-jobs/auto-receive-ready' && req.method === 'POST') {
    const signed = account(req);
    req.procurementIdentity = {id: signed.id, membership: await procurementMembership(signed)};
    const actor = account(req);
    return json(res, await autoReceiveReadyJobs(actor.id));
  }
  const aiJob = /^\/api\/warehouse\/ai-jobs(?:\/([\w-]+))?(?:\/(photo|retry|submit))?$/.exec(path);
  if (aiJob) {
    const user = account(req,{recordUsage:false});
    const id = aiJob[1];
    const action = aiJob[2] || '';
    if (!id && req.method === 'POST') {
      if (!warehouseAiInfo().enabled) fail(503,'仓库 AI 尚未配置。');
      const bytes = await readPhotoBytes(req);
      let jpeg;
      try { jpeg = await cleanAiPhoto(bytes); }
      catch (error) {
        if (error.code === 'ENOENT' || String(error.stderr).includes("No module named 'PIL'")) fail(503,'照片处理服务暂不可用，请稍后重试。');
        fail(422,'无法读取照片，请选择有效的 JPEG、PNG 或 WebP 图片。');
      }
      const location = (params.get('location') || '').trim();
      if (location.length > 160 || location.includes('\0')) fail(400,'库位最多 160 字。');
      const result = await enqueueWarehouseAiJob({
        userId:user.id, teamId:(params.get('teamId') || '').trim(), mode:params.get('mode') || 'auto',
        filename:params.get('filename') || '', jpeg,
        autoReceive:params.get('autoReceive') !== '0', location,
      });
      return json(res,result,202);
    }
    if (!id && req.method === 'GET') return json(res,listWarehouseAiJobs(user.id));
    if (!id) fail(404,'找不到后台识别接口。');
    if (action === 'photo' && req.method === 'GET') {
      const bytes = await photoForWarehouseAiJob(user.id,id);
      res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':bytes.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      return res.end(bytes);
    }
    if (action === 'retry' && req.method === 'POST') return json(res,{job:retryWarehouseAiJob(user.id,id,params.get('mode'))});
    if (action === 'submit' && req.method === 'POST') {
      const signed = account(req);
      req.procurementIdentity = {id: signed.id, membership: await procurementMembership(signed)};
      const actor = account(req);
      const rawIds = (params.get('itemIds') || '').split(',').map(value => value.trim()).filter(Boolean);
      const location = (params.get('location') || '').trim();
      if (location.length > 160 || location.includes('\0')) fail(400,'库位最多 160 字。');
      return json(res,await submitWarehouseAiJob(actor,id,rawIds,location,req,batchReceive),201);
    }
    if (!action && req.method === 'DELETE') return json(res,await deleteWarehouseAiJob(user.id,id));
    fail(404,'找不到后台识别接口。');
  }
  const signed = account(req);
  req.procurementIdentity = {id: signed.id, membership: await procurementMembership(signed)};
  const user = account(req);
  if (path === '/api/warehouse' && req.method === 'GET') return json(res,transaction(() => warehouseLists(user),false));
  const proof = /^\/api\/warehouse\/receipts\/([\w-]+)\/photo$/.exec(path);
  if (proof && req.method === 'GET') {
    const id = proof[1];
    const onDisk = db.prepare('SELECT 1 FROM warehouse_photo_files WHERE receipt_id=?').get(id);
    if (onDisk) {
      let handle;
      try { handle = await open(join(photoDirectory, id + '.jpg'), 'r'); }
      catch (error) { if (error.code === 'ENOENT') fail(404,'这条入库记录没有照片。'); throw error; }
      try {
        const info = await handle.stat();
        res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':info.size,
          'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
        return await pipeline(handle.createReadStream({autoClose:false}), res);
      } finally { await handle.close(); }
    }
    const bytes = db.prepare('SELECT jpeg FROM warehouse_photos WHERE receipt_id=?').get(id)?.jpeg;
    if (!bytes) fail(404,'这条入库记录没有照片。');
    return res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':bytes.length,
      'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).end(bytes);
  }
  if (path === '/api/warehouse/pending/batch-receive' && req.method === 'POST') {
    const rawIds = (params.get('itemIds') || '').split(',').map(value => value.trim()).filter(Boolean);
    if (!rawIds.length || rawIds.length > 50 || rawIds.some(value => !/^[\w-]+$/.test(value))) fail(400,'请提供 1 至 50 个有效物料 ID。');
    const location = (params.get('location') || '').trim();
    if (location.length > 160 || location.includes('\0')) fail(400,'库位最多 160 字。');
    return json(res,await batchReceive(user,req,rawIds,location),201);
  }
  const incoming = /^\/api\/warehouse\/pending\/([\w-]+)\/receive$/.exec(path);
  if (incoming && req.method === 'POST') {
    const location = (params.get('location') || '').trim();
    if (location.length > 160 || location.includes('\0')) fail(400,'库位最多 160 字。');
    pendingItem(incoming[1]);
    const photo = await readPhoto(req);
    const result = await storeReceipt(req,user,incoming[1],location,photo);
    return json(res,result,201);
  }
  fail(404,'找不到入库接口。');
}
