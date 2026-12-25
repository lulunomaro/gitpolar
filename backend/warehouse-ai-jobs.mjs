import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { procurementRoot } from './config.mjs';
import { db } from './store.mjs';
import { fail } from './auth.mjs';
import { ensureColumn } from './core/migrations.mjs';
import { runWarehouseAiRecognition, warehouseAiInfo } from './warehouse-ai.mjs';

const photoDirectory = join(procurementRoot, 'ai-queue-photos');
const idPattern = /^[\w-]+$/;
const maxJobsPerUser = 200;
const maxVisibleJobs = 120;
const concurrency = envNumber('WAREHOUSE_AI_WORKER_CONCURRENCY',2,1,4);
const delayBetweenJobs = 250;
const retryDelays = [5000,15000,45000];
const inFlight = new Map();
const submittingIds = new Set();
let stopped = false;
let timer = null;
let running = 0;
let context = { getPending: async () => [], getReceived: async () => [], batchReceive: null, autoReceiveJob: null };

function envNumber(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.max(min,Math.min(max,Math.trunc(value))) : fallback;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS warehouse_ai_jobs (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    team_id TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'auto',
    filename TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    result_json TEXT,
    submitted_count INTEGER NOT NULL DEFAULT 0,
    auto_receive INTEGER NOT NULL DEFAULT 1,
    auto_received_count INTEGER NOT NULL DEFAULT 0,
    auto_note TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS warehouse_ai_jobs_user ON warehouse_ai_jobs(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS warehouse_ai_jobs_queue ON warehouse_ai_jobs(state, retry_at, created_at);
`);
ensureColumn('warehouse_ai_jobs', 'auto_receive', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('warehouse_ai_jobs', 'auto_received_count', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('warehouse_ai_jobs', 'auto_note', "TEXT NOT NULL DEFAULT ''");

const publicJob = row => ({
  id:row.id, userId:row.user_id, teamId:row.team_id, mode:row.mode, filename:row.filename,
  state:row.state, attempts:row.attempts, retryAt:row.retry_at, error:row.error,
  submittedCount:row.submitted_count, location:row.location, createdAt:row.created_at, updatedAt:row.updated_at,
  autoReceive:Boolean(row.auto_receive), autoReceivedCount:row.auto_received_count || 0, autoNote:row.auto_note || '',
  ...(row.result_json ? {result:parseResult(row.result_json)} : {}),
});
function parseResult(value) { try { return JSON.parse(value); } catch { return null; } }
function assertId(id) { if (!idPattern.test(id || '')) fail(404,'没有这个后台识别任务。'); }
function getOwnedJob(userId,id) {
  assertId(id);
  const row = db.prepare('SELECT * FROM warehouse_ai_jobs WHERE id=? AND user_id=?').get(id,userId);
  if (!row) fail(404,'没有这个后台识别任务。');
  return row;
}
function countsFor(userId) {
  const counts = {queued:0,processing:0,ready:0,failed:0,submitted:0,total:0};
  for (const row of db.prepare('SELECT state,COUNT(*) AS n FROM warehouse_ai_jobs WHERE user_id=? GROUP BY state').all(userId)) {
    if (row.state in counts) counts[row.state] = Number(row.n);
    counts.total += Number(row.n);
  }
  return counts;
}
function resultWithCounts(userId, extra = {}) { return {...extra, counts:countsFor(userId)}; }

function cleanup() {
  const cutoffSubmitted = Date.now() - 24 * 60 * 60 * 1000;
  const cutoffOld = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const rows = db.prepare(`SELECT id FROM warehouse_ai_jobs WHERE
    (state='submitted' AND updated_at<?) OR (state IN ('cancelled','failed') AND updated_at<?)`)
    .all(cutoffSubmitted,cutoffOld);
  if (!rows.length) return;
  db.prepare(`DELETE FROM warehouse_ai_jobs WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map(row => row.id));
  for (const row of rows) rm(join(photoDirectory,row.id+'.jpg'),{force:true}).catch(() => {});
}

function recoverProcessing() {
  db.prepare("UPDATE warehouse_ai_jobs SET state='queued',retry_at=0,updated_at=? WHERE state='processing'").run(Date.now());
}

export function configureWarehouseAiJobs(next) {
  context = {...context,...next};
}

export function wakeWorker(delay = 0) {
  if (stopped) return;
  clearTimeout(timer);
  timer = setTimeout(() => processPool().catch(error => {
    console.error('仓库 AI 后台队列：',error.message);
    wakeWorker(15000);
  }),Math.max(0,delay));
  timer.unref?.();
}

function claimNext() {
  const row = db.prepare(`SELECT * FROM warehouse_ai_jobs
    WHERE state='queued' AND retry_at<=? ORDER BY created_at,rowid LIMIT 1`).get(Date.now());
  if (!row) return null;
  const changed = db.prepare("UPDATE warehouse_ai_jobs SET state='processing',updated_at=? WHERE id=? AND state='queued'")
    .run(Date.now(),row.id).changes;
  return changed ? {...row,state:'processing'} : null;
}

function isProcessing(id) { return Boolean(db.prepare("SELECT 1 FROM warehouse_ai_jobs WHERE id=? AND state='processing'").get(id)); }
function requeueOrFail(job,error) {
  if (!isProcessing(job.id)) return;
  const message = error?.status === 429 ? '上游识别服务限流，稍后自动重试。'
    : error?.status === 503 ? '识别服务暂时不可用，稍后自动重试。'
    : error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' ? '上游识别服务超时，稍后自动重试。'
    : error?.code === 'ENOENT' ? '后台识别照片缺失，请重试。'
    : (error?.message && !/^fetch failed$/i.test(error.message) ? error.message : '上游识别服务连接失败，稍后自动重试。');
  if (error?.name === 'AbortError') {
    db.prepare("UPDATE warehouse_ai_jobs SET state='queued',retry_at=0,updated_at=? WHERE id=? AND state='processing'")
      .run(Date.now(),job.id);
    return;
  }
  if (error?.status === 503) {
    db.prepare("UPDATE warehouse_ai_jobs SET state='queued',error=?,retry_at=?,updated_at=? WHERE id=? AND state='processing'")
      .run(message,Date.now()+30000,Date.now(),job.id);
    return;
  }
  const attempts = job.attempts + 1;
  if (error?.retryable !== false && attempts < 4) {
    db.prepare("UPDATE warehouse_ai_jobs SET state='queued',attempts=?,error=?,retry_at=?,updated_at=? WHERE id=? AND state='processing'")
      .run(attempts,message,Date.now()+(retryDelays[attempts-1] || 45000),Date.now(),job.id);
  } else {
    db.prepare("UPDATE warehouse_ai_jobs SET state='failed',attempts=?,error=?,retry_at=0,updated_at=? WHERE id=? AND state='processing'")
      .run(attempts,message,Date.now(),job.id);
  }
}

async function tryAutoReceive(job, result, jpeg) {
  if (!context.autoReceiveJob) return;
  if (submittingIds.has(job.id)) return;
  const matches = Array.isArray(result?.matches) ? result.matches : [];
  const autoIds = [...new Set(matches.filter(item => item?.autoSelect && idPattern.test(item.itemId || '')).map(item => item.itemId))];
  const alreadyReceived = Array.isArray(result?.alreadyReceived) ? result.alreadyReceived : [];
  if (!autoIds.length) {
    const note = matches.length
      ? '存在置信度不足或需核对数量/订单/厚度的项，请人工确认'
      : alreadyReceived.length
        ? `检测到该照片对应物料可能已入库（匹配 ${alreadyReceived.length} 条已入库记录），已跳过重复入库`
        : '未匹配到待入库物料，请手动补选或重拍';
    db.prepare("UPDATE warehouse_ai_jobs SET auto_note=?,updated_at=? WHERE id=? AND state='ready'").run(note,Date.now(),job.id);
    return;
  }
  submittingIds.add(job.id);
  try {
    const batch = await context.autoReceiveJob(job.user_id, autoIds, job.location || '', jpeg);
    const receivedIds = new Set((batch.received || []).map(item => item.itemId));
    const receivedCount = receivedIds.size;
    if (!receivedCount) {
      const note = '高置信度项均已入库或状态变化，请刷新核对';
      db.prepare("UPDATE warehouse_ai_jobs SET auto_note=?,updated_at=? WHERE id=? AND state='ready'").run(note,Date.now(),job.id);
      return;
    }
    const remaining = matches.filter(item => !receivedIds.has(item.itemId));
    if (!remaining.length) {
      const note = `AI 已自动入库 ${receivedCount} 项`;
      db.prepare("UPDATE warehouse_ai_jobs SET state='submitted',submitted_count=submitted_count+?,auto_received_count=auto_received_count+?,auto_note=?,updated_at=? WHERE id=? AND state='ready'")
        .run(receivedCount,receivedCount,note,Date.now(),job.id);
      await rm(join(photoDirectory,job.id+'.jpg'),{force:true});
    } else {
      const note = `AI 已自动入库 ${receivedCount} 项，剩余 ${remaining.length} 项需人工确认`;
      db.prepare("UPDATE warehouse_ai_jobs SET submitted_count=submitted_count+?,auto_received_count=auto_received_count+?,auto_note=?,updated_at=? WHERE id=? AND state='ready'")
        .run(receivedCount,receivedCount,note,Date.now(),job.id);
    }
  } catch (error) {
    const note = `自动入库未完成：${String(error?.message || '请手动确认').slice(0,120)}`;
    db.prepare("UPDATE warehouse_ai_jobs SET auto_note=?,updated_at=? WHERE id=? AND state='ready'").run(note,Date.now(),job.id);
  } finally {
    submittingIds.delete(job.id);
  }
}

async function processJob(job) {
  const controller = new AbortController();
  inFlight.set(job.id,controller);
  try {
    const jpeg = await readFile(join(photoDirectory,job.id+'.jpg'));
    const pending = await context.getPending(job.user_id,job.team_id);
    const received = context.getReceived ? await context.getReceived(job.user_id,job.team_id) : [];
    const result = await runWarehouseAiRecognition({jpeg,pending,received,mode:job.mode,signal:controller.signal});
    if (!isProcessing(job.id)) return;
    db.prepare("UPDATE warehouse_ai_jobs SET state='ready',error='',retry_at=0,auto_note='',result_json=?,updated_at=? WHERE id=? AND state='processing'")
      .run(JSON.stringify(result),Date.now(),job.id);
    if (job.auto_receive) await tryAutoReceive(job, result, jpeg);
  } catch (error) {
    requeueOrFail(job,error);
  } finally {
    inFlight.delete(job.id);
  }
}

async function processPool() {
  if (stopped) return;
  cleanup();
  while (running < concurrency) {
    const job = claimNext();
    if (!job) break;
    running++;
    processJob(job).finally(() => {
      running--;
      setTimeout(() => wakeWorker(),delayBetweenJobs).unref?.();
    });
  }
  if (running || db.prepare("SELECT 1 FROM warehouse_ai_jobs WHERE state='queued' AND retry_at<=? LIMIT 1").get(Date.now())) wakeWorker(delayBetweenJobs);
  else wakeWorker(15000);
}

export function startWarehouseAiJobs() {
  stopped = false;
  recoverProcessing();
  cleanup();
  wakeWorker();
  return stopWarehouseAiJobs;
}
export function stopWarehouseAiJobs() {
  stopped = true;
  clearTimeout(timer);
  for (const controller of inFlight.values()) controller.abort();
  inFlight.clear();
}

export async function enqueueWarehouseAiJob({userId,teamId='',mode='auto',filename='',jpeg,autoReceive=true,location=''}) {
  const info = warehouseAiInfo();
  if (!info.enabled) fail(503,'仓库 AI 尚未配置。');
  const unfinished = db.prepare("SELECT COUNT(*) AS n FROM warehouse_ai_jobs WHERE user_id=? AND state IN ('queued','processing')").get(userId).n;
  if (unfinished >= maxJobsPerUser) fail(429,'后台待识别队列已满（200 张），请先核对入库或移除部分照片。');
  const id = randomUUID();
  const at = Date.now();
  await mkdir(photoDirectory,{recursive:true});
  await writeFile(join(photoDirectory,id+'.jpg'),jpeg,{flag:'wx',mode:0o600});
  try {
    db.prepare(`INSERT INTO warehouse_ai_jobs(id,user_id,team_id,mode,filename,state,auto_receive,location,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id,userId,String(teamId).slice(0,120),['auto','carbon','express'].includes(mode) ? mode : 'auto',String(filename).replace(/[\0\r\n]/g,' ').slice(0,180),'queued',autoReceive ? 1 : 0,String(location || '').trim().replace(/\0/g,'').slice(0,160),at,at);
  } catch (error) {
    await rm(join(photoDirectory,id+'.jpg'),{force:true});
    throw error;
  }
  wakeWorker();
  return resultWithCounts(userId,{job:publicJob(db.prepare('SELECT * FROM warehouse_ai_jobs WHERE id=?').get(id))});
}

export async function autoReceiveReadyJobs(userId) {
  const rows = db.prepare("SELECT * FROM warehouse_ai_jobs WHERE user_id=? AND state='ready' ORDER BY created_at,rowid").all(userId);
  let receivedTotal = 0, submittedJobs = 0;
  for (const row of rows) {
    const result = parseResult(row.result_json);
    if (!result?.matches?.some(item => item?.autoSelect)) continue;
    let jpeg;
    try {
      jpeg = await readFile(join(photoDirectory, row.id + '.jpg'));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error(`[warehouse-ai-jobs] readFile failed for job ${row.id}:`, err?.message || err);
      }
      continue;
    }
    const before = row.auto_received_count || 0;
    await tryAutoReceive(row, result, jpeg);
    const after = db.prepare('SELECT state,auto_received_count FROM warehouse_ai_jobs WHERE id=?').get(row.id);
    if (after) {
      receivedTotal += Math.max(0,(after.auto_received_count || 0) - before);
      if (after.state === 'submitted') submittedJobs++;
    }
  }
  return resultWithCounts(userId,{receivedTotal,submittedJobs});
}

export function listWarehouseAiJobs(userId) {
  cleanup();
  const rows = db.prepare('SELECT * FROM warehouse_ai_jobs WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(userId,maxVisibleJobs).reverse();
  const queuePositionById = {};
  let position = 0;
  for (const row of db.prepare("SELECT id FROM warehouse_ai_jobs WHERE user_id=? AND state='queued' ORDER BY created_at,rowid").all(userId)) queuePositionById[row.id] = ++position;
  return resultWithCounts(userId,{jobs:rows.map(publicJob),queuePositionById,enabled:warehouseAiInfo().enabled,modelLabel:warehouseAiInfo().modelLabel});
}

export async function photoForWarehouseAiJob(userId,id) {
  getOwnedJob(userId,id);
  try { return await readFile(join(photoDirectory,id+'.jpg')); }
  catch (error) { if (error.code === 'ENOENT') fail(404,'这张后台识别照片已清理。'); throw error; }
}

export function retryWarehouseAiJob(userId,id,mode) {
  const row = getOwnedJob(userId,id);
  inFlight.get(id)?.abort();
  const nextMode = ['auto','carbon','express'].includes(mode) ? mode : row.mode;
  db.prepare("UPDATE warehouse_ai_jobs SET mode=?,state='queued',attempts=0,retry_at=0,error='',result_json=NULL,updated_at=? WHERE id=? AND user_id=?")
    .run(nextMode,Date.now(),id,userId);
  wakeWorker();
  return publicJob(db.prepare('SELECT * FROM warehouse_ai_jobs WHERE id=?').get(id));
}

export async function submitWarehouseAiJob(user,id,itemIds,location,req,batchReceive) {
  const userId = user.id;
  if (submittingIds.has(id)) fail(409,'这张照片正在提交入库，请稍候。');
  submittingIds.add(id);
  try {
    const row = getOwnedJob(userId,id);
    if (!['ready','failed'].includes(row.state)) fail(409,'这张照片还没有完成识别。');
    if (!Array.isArray(itemIds) || !itemIds.length || itemIds.length > 50 || itemIds.some(value => !idPattern.test(value)))
      fail(400,'请提供 1 至 50 个有效物料 ID。');
    let jpeg;
    try { jpeg = await readFile(join(photoDirectory,id+'.jpg')); }
    catch (error) { if (error.code === 'ENOENT') fail(404,'暂存照片已丢失，请重拍入库。'); throw error; }
    const result = await batchReceive(user,req,[...new Set(itemIds)],location,jpeg);
    if (result.received.length > 0) {
      db.prepare("UPDATE warehouse_ai_jobs SET state='submitted',submitted_count=?,location=?,updated_at=? WHERE id=? AND user_id=? AND state IN ('ready','failed')")
        .run(result.received.length,location,Date.now(),id,userId);
      await rm(join(photoDirectory,id+'.jpg'),{force:true});
    }
    return {job:publicJob(db.prepare('SELECT * FROM warehouse_ai_jobs WHERE id=?').get(id)),...result};
  } finally {
    submittingIds.delete(id);
  }
}

export async function deleteWarehouseAiJob(userId,id) {
  const row = getOwnedJob(userId,id);
  inFlight.get(id)?.abort();
  db.prepare('DELETE FROM warehouse_ai_jobs WHERE id=? AND user_id=?').run(id,userId);
  await rm(join(photoDirectory,id+'.jpg'),{force:true});
  return resultWithCounts(userId,{ok:true});
}

startWarehouseAiJobs();
