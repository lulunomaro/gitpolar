import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, getAccountAccess, now } from './store.mjs';
import { authProvider, personalWorkspacesEnabled, root } from './config.mjs';
import { requestOrigin } from './request-origin.mjs';
import { HttpError, body, fail, hash, json } from './auth.mjs';
import { getAgencyAccount } from './agency.mjs';
import { getBitLearnerAccount } from './bit-learner.mjs';

export const APP_SYNC_MCP_ENDPOINT_PATH = '/mcp/dev-sync';
export const APP_SYNC_MCP_TOKEN_PREFIX = 'gpd_mcp_';

export const APP_SYNC_MCP_SCOPES = [
  { id: 'dev-sync:read', label: '读取待同步清单', description: '查询尚未同步给 App 的功能列表、后端 API 契约与涉及文件' },
  { id: 'dev-sync:write', label: '登记与认领回写', description: '登记新 Web 未同步功能、认领 App 开发任务（防多人 AI 撞车）及回写已同步状态' },
];

export const APP_SYNC_STATUS_LABELS = {
  pending_app: '未同步至 App',
  in_progress: 'App 同步开发中',
  synced: '已同步至 App',
};

const VALID_STATUSES = new Set(['pending_app', 'in_progress', 'synced']);
const VALID_PRIORITIES = new Set(['high', 'medium', 'low']);
const SCOPE_SET = new Set(APP_SYNC_MCP_SCOPES.map(item => item.id));
const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'];
const MAX_BODY_BYTES = 1024 * 1024;
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const AUTH_FAIL_LIMIT = 30;
const TOKEN_RATE_WINDOW_MS = 60 * 1000;
const TOKEN_RATE_LIMIT = 120;
const AUDIT_RETENTION_DAYS = 90;

const authFailuresByIp = new Map();
const callsByToken = new Map();

db.exec(`
  CREATE TABLE IF NOT EXISTS app_feature_sync (
    id TEXT PRIMARY KEY,
    module TEXT NOT NULL DEFAULT 'general',
    module_label TEXT NOT NULL DEFAULT '通用模块',
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_app' CHECK(status IN ('pending_app','in_progress','synced')),
    priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('high','medium','low')),
    summary TEXT NOT NULL DEFAULT '',
    web_version_note TEXT NOT NULL DEFAULT '',
    target_app_version TEXT NOT NULL DEFAULT '',
    synced_app_version TEXT NOT NULL DEFAULT '',
    api_contract TEXT NOT NULL DEFAULT '',
    web_files_json TEXT NOT NULL DEFAULT '[]',
    checklist_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'repo',
    repo_status TEXT NOT NULL DEFAULT '',
    claimed_by TEXT NOT NULL DEFAULT '',
    claimed_at TEXT,
    synced_by TEXT NOT NULL DEFAULT '',
    synced_at TEXT,
    sync_note TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS app_feature_sync_status ON app_feature_sync(status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS app_sync_mcp_tokens (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    name TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    expires_at TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    last_used_ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS app_sync_mcp_tokens_user ON app_sync_mcp_tokens(user_id);

  CREATE TABLE IF NOT EXISTS app_sync_mcp_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    method TEXT NOT NULL,
    tool_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS app_sync_mcp_audit_time ON app_sync_mcp_audit(created_at DESC);
`);

let lastBacklogMtimeMs = -1;
let lastBacklogPath = '';
let cachedReleaseMtimeMs = -1;
let cachedAndroidRelease = null;

function resolveBacklogFilePath() {
  const custom = String(process.env.APP_SYNC_BACKLOG_FILE || '').trim();
  return custom ? resolve(custom) : resolve(root, 'config/app-sync-backlog.json');
}

function readCurrentAndroidRelease() {
  const manifestPath = resolve(root, 'apps/android/releases/latest.json');
  try {
    if (!existsSync(manifestPath)) return null;
    const info = statSync(manifestPath);
    if (cachedAndroidRelease && cachedReleaseMtimeMs === info.mtimeMs) {
      return cachedAndroidRelease;
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    cachedReleaseMtimeMs = info.mtimeMs;
    cachedAndroidRelease = {
      versionName: String(parsed.versionName || '').trim() || null,
      versionCode: Number.isInteger(parsed.versionCode) ? parsed.versionCode : null,
      publishedAt: String(parsed.publishedAt || '').trim() || null,
    };
    return cachedAndroidRelease;
  } catch {
    return null;
  }
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function cleanText(value, max, label, required = false) {
  const result = value == null ? '' : String(value).trim();
  if (result.length > max || result.includes('\0') || (required && !result)) {
    fail(400, `${label}无效。`);
  }
  return result;
}

function normalizeStringList(raw, maxItems = 40, maxLen = 300) {
  if (raw == null) return [];
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      : null;
  if (!list) fail(400, '列表字段格式无效。');
  const out = [];
  for (const entry of list) {
    const clean = String(entry ?? '').trim();
    if (!clean) continue;
    if (clean.length > maxLen || clean.includes('\0')) fail(400, '列表项长度超出限制。');
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeFeatureId(rawId, fallbackTitle = '') {
  const candidate = String(rawId || '').trim().toLowerCase();
  if (candidate) {
    if (!/^[a-z0-9][a-z0-9._-]{1,79}$/.test(candidate)) {
      fail(400, '功能标识 ID 仅允许使用小写字母、数字、连字符、下划线或点（2–80 位）。');
    }
    return candidate;
  }
  const slugBase = String(fallbackTitle || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = randomBytes(4).toString('hex');
  return slugBase ? `${slugBase}-${suffix}` : `feature-${suffix}`;
}

export function ensureRepoAppSyncLoaded(force = false) {
  const filePath = resolveBacklogFilePath();
  if (!existsSync(filePath)) return;
  let info;
  try {
    info = statSync(filePath);
  } catch {
    return;
  }
  if (!force && filePath === lastBacklogPath && info.mtimeMs === lastBacklogMtimeMs) {
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.error('Failed to parse app-sync-backlog.json:', err.message);
    return;
  }
  const items = Array.isArray(parsed?.features) ? parsed.features : [];
  if (!items.length) {
    lastBacklogPath = filePath;
    lastBacklogMtimeMs = info.mtimeMs;
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const selectStmt = db.prepare('SELECT * FROM app_feature_sync WHERE id=?');
    const insertStmt = db.prepare(`
      INSERT INTO app_feature_sync(
        id, module, module_label, title, status, priority, summary,
        web_version_note, target_app_version, synced_app_version,
        api_contract, web_files_json, checklist_json,
        source, repo_status, synced_by, synced_at, added_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const updateStmt = db.prepare(`
      UPDATE app_feature_sync SET
        module=?, module_label=?, title=?, status=?, priority=?, summary=?,
        web_version_note=?, target_app_version=?, synced_app_version=?,
        api_contract=?, web_files_json=?, checklist_json=?,
        repo_status=?, synced_by=?, synced_at=?, updated_at=?
      WHERE id=?
    `);

    const nowIso = now();
    for (const raw of items) {
      const id = String(raw?.id || '').trim().toLowerCase();
      const title = String(raw?.title || '').trim();
      if (!id || !title) continue;
      const module = String(raw.module || 'general').trim().slice(0, 64) || 'general';
      const moduleLabel = String(raw.moduleLabel || module).trim().slice(0, 64) || module;
      const repoStatus = VALID_STATUSES.has(raw.status) ? raw.status : 'pending_app';
      const priority = VALID_PRIORITIES.has(raw.priority) ? raw.priority : 'medium';
      const summary = String(raw.summary || '').trim().slice(0, 4000);
      const webVersionNote = String(raw.webVersionNote || '').trim().slice(0, 240);
      const targetAppVersion = String(raw.targetAppVersion || '').trim().slice(0, 40);
      const repoSyncedVersion = String(raw.syncedAppVersion || '').trim().slice(0, 40);
      const apiContract = String(raw.apiContract || '').trim().slice(0, 12000);
      const webFilesJson = JSON.stringify(Array.isArray(raw.webFiles) ? raw.webFiles.map(v => String(v || '').trim()).filter(Boolean) : []);
      const checklistJson = JSON.stringify(Array.isArray(raw.appSyncChecklist) ? raw.appSyncChecklist.map(v => String(v || '').trim()).filter(Boolean) : []);
      const addedBy = String(raw.addedBy || 'repo').trim().slice(0, 80);
      const createdAt = raw.createdAt && Number.isFinite(Date.parse(raw.createdAt)) ? new Date(Date.parse(raw.createdAt)).toISOString() : nowIso;
      const updatedAt = raw.updatedAt && Number.isFinite(Date.parse(raw.updatedAt)) ? new Date(Date.parse(raw.updatedAt)).toISOString() : nowIso;

      const existing = selectStmt.get(id);
      if (!existing) {
        insertStmt.run(
          id, module, moduleLabel, title, repoStatus, priority, summary,
          webVersionNote, targetAppVersion, repoStatus === 'synced' ? (repoSyncedVersion || targetAppVersion) : repoSyncedVersion,
          apiContract, webFilesJson, checklistJson,
          'repo', repoStatus,
          repoStatus === 'synced' ? addedBy : '',
          repoStatus === 'synced' ? updatedAt : null,
          addedBy, createdAt, updatedAt,
        );
      } else {
        // Preserve online runtime status (in_progress / synced / reopened) unless repo JSON itself transitioned status.
        const repoTransitioned = existing.repo_status !== repoStatus;
        const nextStatus = repoTransitioned ? repoStatus : existing.status;
        const nextSyncedVersion = nextStatus === 'synced'
          ? (existing.synced_app_version || repoSyncedVersion || targetAppVersion)
          : existing.synced_app_version;
        const nextSyncedBy = nextStatus === 'synced'
          ? (existing.synced_by || addedBy || 'repo')
          : existing.synced_by;
        const nextSyncedAt = nextStatus === 'synced'
          ? (existing.synced_at || nowIso)
          : existing.synced_at;
        const metadataChanged = (
          existing.module !== module
          || existing.module_label !== moduleLabel
          || existing.title !== title
          || existing.priority !== priority
          || existing.summary !== summary
          || existing.web_version_note !== webVersionNote
          || existing.target_app_version !== targetAppVersion
          || existing.api_contract !== apiContract
          || existing.web_files_json !== webFilesJson
          || existing.checklist_json !== checklistJson
          || repoTransitioned
        );
        if (metadataChanged) {
          updateStmt.run(
            module, moduleLabel, title, nextStatus, priority, summary,
            webVersionNote, targetAppVersion, nextSyncedVersion,
            apiContract, webFilesJson, checklistJson,
            repoStatus, nextSyncedBy, nextSyncedAt,
            repoTransitioned ? nowIso : existing.updated_at,
            id,
          );
        }
      }
    }
    db.exec('COMMIT');
    lastBacklogPath = filePath;
    lastBacklogMtimeMs = info.mtimeMs;
  } catch (err) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    console.error('Failed to sync app-sync-backlog.json into SQLite:', err.message);
  }
}

function formatFeatureRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    module: row.module,
    moduleLabel: row.module_label || row.module,
    title: row.title,
    status: row.status,
    statusLabel: APP_SYNC_STATUS_LABELS[row.status] || row.status,
    priority: row.priority,
    summary: row.summary,
    webVersionNote: row.web_version_note || '',
    targetAppVersion: row.target_app_version || '',
    syncedAppVersion: row.synced_app_version || '',
    apiContract: row.api_contract || '',
    webFiles: parseJsonArray(row.web_files_json),
    appSyncChecklist: parseJsonArray(row.checklist_json),
    source: row.source || 'repo',
    inRepoBacklog: Boolean(row.repo_status),
    claimedBy: row.claimed_by || '',
    claimedAt: row.claimed_at || null,
    syncedBy: row.synced_by || '',
    syncedAt: row.synced_at || null,
    syncNote: row.sync_note || '',
    addedBy: row.added_by || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getAppSyncOverviewCounts() {
  ensureRepoAppSyncLoaded();
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status='pending_app' THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN status='in_progress' THEN 1 ELSE 0 END) AS in_progress_count,
      SUM(CASE WHEN status='synced' THEN 1 ELSE 0 END) AS synced_count
    FROM app_feature_sync
  `).get();
  const pendingCount = Number(row?.pending_count || 0);
  const inProgressCount = Number(row?.in_progress_count || 0);
  const syncedCount = Number(row?.synced_count || 0);
  const androidRelease = readCurrentAndroidRelease();
  return {
    totalCount: Number(row?.total || 0),
    pendingCount,
    inProgressCount,
    syncedCount,
    unsyncedCount: pendingCount + inProgressCount,
    currentAndroidVersion: androidRelease?.versionName || null,
    currentAndroidVersionCode: androidRelease?.versionCode || null,
  };
}

export function listAppSyncFeatures({ status = '', module = '', includeSynced = true } = {}) {
  ensureRepoAppSyncLoaded();
  const clauses = [];
  const args = [];
  if (status && status !== 'all') {
    if (status === 'unsynced') {
      clauses.push("status IN ('pending_app', 'in_progress')");
    } else if (VALID_STATUSES.has(status)) {
      clauses.push('status = ?');
      args.push(status);
    } else {
      fail(400, `无效的同步状态筛选值：${status}`);
    }
  } else if (!includeSynced) {
    clauses.push("status IN ('pending_app', 'in_progress')");
  }
  if (module) {
    clauses.push('module = ?');
    args.push(String(module).trim());
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT * FROM app_feature_sync
    ${whereSql}
    ORDER BY
      CASE status WHEN 'in_progress' THEN 0 WHEN 'pending_app' THEN 1 ELSE 2 END ASC,
      CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
      updated_at DESC,
      created_at DESC
  `).all(...args);
  return rows.map(formatFeatureRow);
}

export function getAppSyncFeature(id) {
  ensureRepoAppSyncLoaded();
  const cleanId = cleanText(id, 80, '功能标识 ID', true).toLowerCase();
  const row = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(cleanId);
  if (!row) fail(404, `找不到标识为「${cleanId}」的 App 同步项。`);
  return formatFeatureRow(row);
}

export function registerAppSyncFeature(input = {}, { actorName = 'admin', source = 'admin' } = {}) {
  ensureRepoAppSyncLoaded();
  const title = cleanText(input.title, 160, '功能标题', true);
  const id = normalizeFeatureId(input.id, title);
  const module = cleanText(input.module || 'general', 64, '所属模块 ID') || 'general';
  const moduleLabel = cleanText(input.moduleLabel || module, 64, '所属模块名称') || module;
  const status = input.status !== undefined
    ? (VALID_STATUSES.has(input.status) ? input.status : fail(400, '无效的同步状态。'))
    : 'pending_app';
  const priority = input.priority !== undefined
    ? (VALID_PRIORITIES.has(input.priority) ? input.priority : fail(400, '无效的优先级。'))
    : 'medium';
  const summary = cleanText(input.summary || '', 4000, '功能说明');
  const webVersionNote = cleanText(input.webVersionNote || '', 240, '网页端版本备注');
  const targetAppVersion = cleanText(input.targetAppVersion || '', 40, '目标 App 版本');
  const apiContract = cleanText(input.apiContract || '', 12000, '后端 API 契约说明');
  const webFiles = normalizeStringList(input.webFiles, 50, 260);
  const checklist = normalizeStringList(input.appSyncChecklist, 40, 400);
  const at = now();

  const existing = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(id);
  if (existing && !input.upsert) {
    fail(409, `功能标识「${id}」已存在，请更换 ID 或直接编辑现有条目。`);
  }

  if (existing) {
    db.prepare(`
      UPDATE app_feature_sync SET
        module=?, module_label=?, title=?, status=?, priority=?, summary=?,
        web_version_note=?, target_app_version=?, api_contract=?,
        web_files_json=?, checklist_json=?, updated_at=?
      WHERE id=?
    `).run(
      module, moduleLabel, title, status, priority, summary,
      webVersionNote, targetAppVersion, apiContract,
      JSON.stringify(webFiles), JSON.stringify(checklist), at, id,
    );
  } else {
    db.prepare(`
      INSERT INTO app_feature_sync(
        id, module, module_label, title, status, priority, summary,
        web_version_note, target_app_version, synced_app_version,
        api_contract, web_files_json, checklist_json,
        source, repo_status, added_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,?,'',?,?,?)
    `).run(
      id, module, moduleLabel, title, status, priority, summary,
      webVersionNote, targetAppVersion,
      apiContract, JSON.stringify(webFiles), JSON.stringify(checklist),
      source, String(actorName || source).slice(0, 80), at, at,
    );
  }
  return getAppSyncFeature(id);
}

export function updateAppSyncFeature(id, patch = {}, { actorName = 'admin' } = {}) {
  ensureRepoAppSyncLoaded();
  const cleanId = cleanText(id, 80, '功能标识 ID', true).toLowerCase();
  const existing = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(cleanId);
  if (!existing) fail(404, `找不到标识为「${cleanId}」的 App 同步项。`);

  const title = patch.title !== undefined ? cleanText(patch.title, 160, '功能标题', true) : existing.title;
  const module = patch.module !== undefined ? (cleanText(patch.module, 64, '所属模块 ID') || 'general') : existing.module;
  const moduleLabel = patch.moduleLabel !== undefined ? (cleanText(patch.moduleLabel, 64, '所属模块名称') || module) : existing.module_label;
  const status = patch.status !== undefined
    ? (VALID_STATUSES.has(patch.status) ? patch.status : fail(400, '无效的同步状态。'))
    : existing.status;
  const priority = patch.priority !== undefined
    ? (VALID_PRIORITIES.has(patch.priority) ? patch.priority : fail(400, '无效的优先级。'))
    : existing.priority;
  const summary = patch.summary !== undefined ? cleanText(patch.summary, 4000, '功能说明') : existing.summary;
  const webVersionNote = patch.webVersionNote !== undefined ? cleanText(patch.webVersionNote, 240, '网页端版本备注') : existing.web_version_note;
  const targetAppVersion = patch.targetAppVersion !== undefined ? cleanText(patch.targetAppVersion, 40, '目标 App 版本') : existing.target_app_version;
  const apiContract = patch.apiContract !== undefined ? cleanText(patch.apiContract, 12000, '后端 API 契约说明') : existing.api_contract;
  const webFilesJson = patch.webFiles !== undefined
    ? JSON.stringify(normalizeStringList(patch.webFiles, 50, 260))
    : existing.web_files_json;
  const checklistJson = patch.appSyncChecklist !== undefined
    ? JSON.stringify(normalizeStringList(patch.appSyncChecklist, 40, 400))
    : existing.checklist_json;
  const syncNote = patch.syncNote !== undefined ? cleanText(patch.syncNote, 1000, '同步备注') : existing.sync_note;
  const at = now();

  let claimedBy = patch.claimedBy !== undefined ? cleanText(patch.claimedBy, 80, '认领人') : existing.claimed_by;
  let claimedAt = existing.claimed_at;
  let syncedAppVersion = patch.syncedAppVersion !== undefined
    ? cleanText(patch.syncedAppVersion, 40, '已同步 App 版本')
    : existing.synced_app_version;
  let syncedBy = existing.synced_by;
  let syncedAt = existing.synced_at;

  if (status === 'pending_app') {
    if (patch.claimedBy === undefined) claimedBy = '';
    claimedAt = claimedBy ? (claimedAt || at) : null;
    syncedBy = '';
    syncedAt = null;
    if (patch.syncedAppVersion === undefined) syncedAppVersion = '';
  } else if (status === 'in_progress') {
    if (!claimedBy) claimedBy = String(actorName || 'admin').slice(0, 80);
    if (!claimedAt || existing.status !== 'in_progress') claimedAt = at;
    syncedBy = '';
    syncedAt = null;
  } else if (status === 'synced') {
    syncedBy = String(patch.syncedBy || actorName || existing.synced_by || 'admin').slice(0, 80);
    if (!syncedAt || existing.status !== 'synced') syncedAt = at;
  }

  db.prepare(`
    UPDATE app_feature_sync SET
      module=?, module_label=?, title=?, status=?, priority=?, summary=?,
      web_version_note=?, target_app_version=?, synced_app_version=?,
      api_contract=?, web_files_json=?, checklist_json=?,
      claimed_by=?, claimed_at=?, synced_by=?, synced_at=?, sync_note=?, updated_at=?
    WHERE id=?
  `).run(
    module, moduleLabel, title, status, priority, summary,
    webVersionNote, targetAppVersion, syncedAppVersion,
    apiContract, webFilesJson, checklistJson,
    claimedBy, claimedAt, syncedBy, syncedAt, syncNote, at, cleanId,
  );
  return getAppSyncFeature(cleanId);
}

export function claimAppSyncFeature(id, { claimedBy, note = '', force = false } = {}) {
  ensureRepoAppSyncLoaded();
  const cleanId = cleanText(id, 80, '功能标识 ID', true).toLowerCase();
  const claimant = cleanText(claimedBy, 80, '认领开发者/Agent', true);
  const cleanNote = cleanText(note, 1000, '认领备注');

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(cleanId);
    if (!existing) fail(404, `找不到标识为「${cleanId}」的 App 同步项。`);
    if (existing.status === 'synced' && !force) {
      fail(409, `功能「${existing.title}」已标记为同步完成（版本 ${existing.synced_app_version || '已上线'}），无需重复认领。`);
    }
    if (
      existing.status === 'in_progress'
      && existing.claimed_by
      && existing.claimed_by !== claimant
      && !force
    ) {
      fail(409, `功能「${existing.title}」当前正由「${existing.claimed_by}」认领开发中；如需强制接手请传 force=true。`);
    }
    const at = now();
    db.prepare(`
      UPDATE app_feature_sync
      SET status='in_progress', claimed_by=?, claimed_at=?, sync_note=CASE WHEN ?<>'' THEN ? ELSE sync_note END, updated_at=?
      WHERE id=?
    `).run(claimant, at, cleanNote, cleanNote, at, cleanId);
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    throw err;
  }
  return getAppSyncFeature(cleanId);
}

export function completeAppSyncFeature(id, { syncedBy, syncedAppVersion = '', note = '' } = {}) {
  ensureRepoAppSyncLoaded();
  const cleanId = cleanText(id, 80, '功能标识 ID', true).toLowerCase();
  const actor = cleanText(syncedBy, 80, '完成人', true);
  const cleanVer = cleanText(syncedAppVersion, 40, '已同步 App 版本');
  const cleanNote = cleanText(note, 1000, '同步验证说明');
  const existing = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(cleanId);
  if (!existing) fail(404, `找不到标识为「${cleanId}」的 App 同步项。`);
  const at = now();
  db.prepare(`
    UPDATE app_feature_sync
    SET status='synced',
        synced_by=?,
        synced_at=?,
        synced_app_version=CASE WHEN ?<>'' THEN ? ELSE COALESCE(NULLIF(synced_app_version,''), target_app_version) END,
        sync_note=CASE WHEN ?<>'' THEN ? ELSE sync_note END,
        updated_at=?
    WHERE id=?
  `).run(actor, at, cleanVer, cleanVer, cleanNote, cleanNote, at, cleanId);
  return getAppSyncFeature(cleanId);
}

export function deleteAppSyncFeature(id) {
  ensureRepoAppSyncLoaded();
  const cleanId = cleanText(id, 80, '功能标识 ID', true).toLowerCase();
  const existing = db.prepare('SELECT * FROM app_feature_sync WHERE id=?').get(cleanId);
  if (!existing) fail(404, `找不到标识为「${cleanId}」的 App 同步项。`);
  if (existing.repo_status) {
    fail(409, '该条目来自 Git 仓库 config/app-sync-backlog.json 契约文件；请将其标记为「已同步至 App」或在仓库 JSON 中移除。');
  }
  db.prepare('DELETE FROM app_feature_sync WHERE id=?').run(cleanId);
  return { deleted: true, id: cleanId };
}

// ---------------------------------------------------------------------------
// Developer Sync MCP Token Management & Isolated Streamable HTTP MCP Endpoint
// ---------------------------------------------------------------------------

function normalizeScopes(rawScopes, fallbackDefault = true) {
  if (rawScopes === undefined && fallbackDefault) return ['dev-sync:read', 'dev-sync:write'];
  if (!Array.isArray(rawScopes)) fail(400, '权限范围必须为数组。');
  const unique = [...new Set(rawScopes.map(v => String(v || '').trim()).filter(Boolean))];
  if (!unique.length) fail(400, '请至少选择一项 MCP 权限范围。');
  for (const scope of unique) {
    if (!SCOPE_SET.has(scope)) fail(400, `未知的研发同步 MCP 权限范围：${scope}`);
  }
  return APP_SYNC_MCP_SCOPES.map(s => s.id).filter(id => unique.includes(id));
}

function normalizeExpiry({ expiresAt, expiresInDays } = {}) {
  if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
    const days = Number(expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) fail(400, '有效期天数须在 1 至 3650 之间。');
    return new Date(Date.now() + Math.trunc(days) * 24 * 60 * 60 * 1000).toISOString();
  }
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null;
  const parsed = Date.parse(String(expiresAt));
  if (!Number.isFinite(parsed) || parsed <= Date.now()) fail(400, '过期时间必须晚于当前时间。');
  return new Date(parsed).toISOString();
}

function formatTokenRow(row) {
  if (!row) return null;
  const expiresMs = row.expiresAt ? Date.parse(row.expiresAt) : null;
  const expired = Boolean(expiresMs && Number.isFinite(expiresMs) && expiresMs <= Date.now());
  return {
    id: row.id,
    tokenPrefix: row.tokenPrefix,
    name: row.name,
    userId: row.userId,
    username: row.username || '',
    userDisplayName: row.userDisplayName || row.username || '',
    scopes: parseJsonArray(row.scopes),
    enabled: Boolean(row.enabled),
    expired,
    expiresAt: row.expiresAt || null,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt || null,
    lastUsedIp: row.lastUsedIp || '',
  };
}

function selectTokenRow(id) {
  return db.prepare(`
    SELECT t.id, t.token_prefix AS tokenPrefix, t.name, t.user_id AS userId,
      u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS userDisplayName,
      t.scopes, t.enabled, t.expires_at AS expiresAt,
      t.created_by AS createdBy, t.created_at AS createdAt, t.updated_at AS updatedAt,
      t.last_used_at AS lastUsedAt, t.last_used_ip AS lastUsedIp
    FROM app_sync_mcp_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.id = ?
  `).get(id);
}

export function listAppSyncMcpTokens() {
  return db.prepare(`
    SELECT t.id, t.token_prefix AS tokenPrefix, t.name, t.user_id AS userId,
      u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS userDisplayName,
      t.scopes, t.enabled, t.expires_at AS expiresAt,
      t.created_by AS createdBy, t.created_at AS createdAt, t.updated_at AS updatedAt,
      t.last_used_at AS lastUsedAt, t.last_used_ip AS lastUsedIp
    FROM app_sync_mcp_tokens t
    JOIN users u ON u.id = t.user_id
    ORDER BY t.created_at DESC, t.id DESC
  `).all().map(formatTokenRow);
}

export function listEligibleAppSyncMcpUsers() {
  return db.prepare(`
    SELECT u.id, u.username, COALESCE(NULLIF(u.display_name,''), u.username) AS name, u.role
    FROM users u
    ORDER BY CASE WHEN u.role='admin' THEN 0 ELSE 1 END, name, u.id
  `).all()
    .filter(row => !getAgencyAccount(row.id) && !getBitLearnerAccount(row.id))
    .filter(row => {
      const acc = getAccountAccess(row.id);
      if (!acc?.user || acc.user.personalOnly) return false;
      return authProvider !== 'feishu' || acc.feishuTeam || (personalWorkspacesEnabled && acc.hasWorkspace && acc.feishuVerified);
    })
    .map(row => ({
      id: row.id,
      username: row.username,
      name: row.name,
      role: row.role,
    }));
}

function resolveBindableDeveloper(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, '请选择有效的开发者绑定账号。');
  if (getAgencyAccount(id) || getBitLearnerAccount(id)) {
    fail(400, '外部代理账号与北理学习队员账号不能绑定研发同步 MCP 令牌。');
  }
  const acc = getAccountAccess(id);
  if (!acc?.user || acc.user.personalOnly) fail(400, '该账号不是正式团队成员，无法绑定研发同步 MCP 令牌。');
  if (authProvider === 'feishu' && !acc.feishuTeam) {
    fail(400, '该账号当前无团队工作区权限，无法绑定研发同步 MCP 令牌。');
  }
  return acc.user;
}

export function createAppSyncMcpToken({ userId, name, scopes, expiresAt, expiresInDays, createdBy = null }) {
  const user = resolveBindableDeveloper(userId);
  const cleanName = cleanText(name, 100, '令牌名称', true);
  const normalizedScopes = normalizeScopes(scopes, true);
  const normalizedExpiry = normalizeExpiry({ expiresAt, expiresInDays });
  const id = randomBytes(12).toString('hex');
  const plaintextToken = `${APP_SYNC_MCP_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenPrefix = `${plaintextToken.slice(0, 14)}…`;
  const at = now();
  db.prepare(`
    INSERT INTO app_sync_mcp_tokens(
      id, hash, token_prefix, name, user_id, scopes, enabled, expires_at, created_by, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(
    id, hash(plaintextToken), tokenPrefix, cleanName, user.id,
    JSON.stringify(normalizedScopes), normalizedExpiry, createdBy ?? null, at, at,
  );
  return {
    tokenRecord: formatTokenRow(selectTokenRow(id)),
    plaintextToken,
  };
}

export function updateAppSyncMcpToken(id, patch = {}) {
  if (!/^[a-f0-9]{12,64}$/.test(String(id || ''))) fail(404, '找不到指定的研发同步 MCP 令牌。');
  const existing = selectTokenRow(id);
  if (!existing) fail(404, '找不到指定的研发同步 MCP 令牌。');
  const nextName = patch.name !== undefined ? cleanText(patch.name, 100, '令牌名称', true) : existing.name;
  const nextScopes = patch.scopes !== undefined ? JSON.stringify(normalizeScopes(patch.scopes, false)) : existing.scopes;
  let nextEnabled = existing.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') fail(400, '启用状态须为布尔值。');
    nextEnabled = patch.enabled ? 1 : 0;
  }
  let nextExpiry = existing.expiresAt;
  if (patch.expiresAt !== undefined || patch.expiresInDays !== undefined) {
    nextExpiry = normalizeExpiry({ expiresAt: patch.expiresAt, expiresInDays: patch.expiresInDays });
  }
  db.prepare(`
    UPDATE app_sync_mcp_tokens
    SET name=?, scopes=?, enabled=?, expires_at=?, updated_at=?
    WHERE id=?
  `).run(nextName, nextScopes, nextEnabled, nextExpiry, now(), id);
  return formatTokenRow(selectTokenRow(id));
}

export function deleteAppSyncMcpToken(id) {
  if (!/^[a-f0-9]{12,64}$/.test(String(id || ''))) fail(404, '找不到指定的研发同步 MCP 令牌。');
  const changed = db.prepare('DELETE FROM app_sync_mcp_tokens WHERE id=?').run(id).changes;
  if (!changed) fail(404, '找不到指定的研发同步 MCP 令牌。');
  return { deleted: true, id };
}

export function listAppSyncMcpAudit(limit = 40) {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 40)));
  return db.prepare(`
    SELECT a.id, a.token_id AS tokenId, COALESCE(t.name, '(已删除)') AS tokenName,
      COALESCE(t.token_prefix, '') AS tokenPrefix,
      a.user_id AS userId, COALESCE(NULLIF(u.display_name,''), u.username, '') AS userDisplayName,
      a.method, a.tool_name AS toolName, a.status, a.detail, a.ip, a.created_at AS createdAt
    FROM app_sync_mcp_audit a
    LEFT JOIN app_sync_mcp_tokens t ON t.id = a.token_id
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC
    LIMIT ?
  `).all(safeLimit);
}

function pruneWindow(map, key, windowMs, at = Date.now()) {
  const cutoff = at - windowMs;
  const values = (map.get(key) || []).filter(ts => ts > cutoff);
  if (values.length) map.set(key, values);
  else map.delete(key);
  return values;
}

function checkIpAuthLimit(ip) {
  const values = pruneWindow(authFailuresByIp, ip, AUTH_FAIL_WINDOW_MS);
  if (values.length >= AUTH_FAIL_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + AUTH_FAIL_WINDOW_MS - Date.now()) / 1000)) };
  }
  return { allowed: true };
}

function recordIpAuthFailure(ip) {
  const at = Date.now();
  const values = pruneWindow(authFailuresByIp, ip, AUTH_FAIL_WINDOW_MS, at);
  values.push(at);
  authFailuresByIp.set(ip, values);
}

function checkTokenRateLimit(tokenId) {
  const at = Date.now();
  const values = pruneWindow(callsByToken, tokenId, TOKEN_RATE_WINDOW_MS, at);
  if (values.length >= TOKEN_RATE_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((values[0] + TOKEN_RATE_WINDOW_MS - at) / 1000)) };
  }
  values.push(at);
  callsByToken.set(tokenId, values);
  return { allowed: true };
}

function recordAudit(tokenId, userId, method, toolName, status, detail, ip) {
  try {
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM app_sync_mcp_audit WHERE created_at < ?').run(cutoff);
    db.prepare(`
      INSERT INTO app_sync_mcp_audit(token_id, user_id, method, tool_name, status, detail, ip, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tokenId, userId, String(method || '').slice(0, 64), String(toolName || '').slice(0, 80),
      status, String(detail || '').slice(0, 240), String(ip || '').slice(0, 120), now(),
    );
  } catch (err) {
    console.error('app-sync-mcp audit failed:', err.message);
  }
}

function authenticateAppSyncMcp(req, res, ip) {
  const failLimit = checkIpAuthLimit(ip);
  if (!failLimit.allowed) {
    res.setHeader('Retry-After', String(failLimit.retryAfter));
    fail(429, '无效 MCP 令牌尝试过于频繁，请稍后再试。');
  }
  const authHeader = String(req.headers.authorization || '').trim();
  if (!authHeader.startsWith(`Bearer ${APP_SYNC_MCP_TOKEN_PREFIX}`)) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-dev-sync-mcp"');
    fail(401, '缺少有效的研发同步 MCP Bearer 令牌（仅接受 gpd_mcp_ 专用令牌）。');
  }
  const rawToken = authHeader.slice('Bearer '.length).trim();
  const record = db.prepare('SELECT * FROM app_sync_mcp_tokens WHERE hash=?').get(hash(rawToken));
  if (!record || !record.enabled) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-dev-sync-mcp"');
    fail(401, '研发同步 MCP 令牌无效或已停用。');
  }
  if (record.expires_at) {
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      recordIpAuthFailure(ip);
      res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-dev-sync-mcp"');
      fail(401, '研发同步 MCP 令牌已过期。');
    }
  }
  if (getAgencyAccount(record.user_id) || getBitLearnerAccount(record.user_id)) {
    recordIpAuthFailure(ip);
    fail(401, '绑定账号无权访问研发同步 MCP。');
  }
  const acc = getAccountAccess(record.user_id);
  if (!acc?.user || acc.user.personalOnly || (authProvider === 'feishu' && !acc.feishuTeam)) {
    recordIpAuthFailure(ip);
    res.setHeader('WWW-Authenticate', 'Bearer realm="gitpolar-dev-sync-mcp"');
    fail(401, '研发同步 MCP 令牌绑定的账号已失去团队访问资格。');
  }
  const rate = checkTokenRateLimit(record.id);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfter));
    fail(429, '研发同步 MCP 请求过于频繁，请稍后重试。');
  }
  const at = now();
  db.prepare('UPDATE app_sync_mcp_tokens SET last_used_at=?, last_used_ip=? WHERE id=?').run(at, String(ip).slice(0, 120), record.id);
  return {
    tokenId: record.id,
    tokenName: record.name,
    scopes: new Set(parseJsonArray(record.scopes)),
    developer: {
      id: acc.user.id,
      username: acc.user.username,
      name: acc.user.name || acc.user.username,
    },
  };
}

function assertObjectArgs(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(400, '工具参数必须为 JSON 对象。');
  return raw;
}

const TOOLS = [
  {
    name: 'dev_sync_list_features',
    scope: 'dev-sync:read',
    description: '列出 Gitpolar 网页端已上线但尚未同步至 App 端的功能清单（默认仅返回未同步与同步中项），包含完整后端 API 契约、涉及源码文件与 App 端适配检查项。开发 App 或排期前应主动调用。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['unsynced', 'pending_app', 'in_progress', 'synced', 'all'],
          description: '默认 unsynced（仅返回 pending_app + in_progress）',
        },
        module: {
          type: 'string',
          description: '可选按模块筛选（如 exams、procurement、warehouse、notifications）',
        },
      },
      additionalProperties: false,
    },
    execute(_ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const status = typeof args.status === 'string' && args.status ? args.status : 'unsynced';
      const summary = getAppSyncOverviewCounts();
      const features = listAppSyncFeatures({ status, module: args.module || '' });
      return { summary, features };
    },
  },
  {
    name: 'dev_sync_get_feature',
    scope: 'dev-sync:read',
    description: '按功能标识 ID 获取单条 App 待同步功能的完整后端 API 契约、涉及文件列表与适配检查清单。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '功能标识 ID，如 exam-entry-window' },
      },
      additionalProperties: false,
    },
    execute(_ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      return { feature: getAppSyncFeature(args.id) };
    },
  },
  {
    name: 'dev_sync_register_feature',
    scope: 'dev-sync:write',
    description: '当开发者的 AI 在网页端新增或升级了功能但暂未同步给 App 时，主动调用此工具在线登记未同步功能契约，以便管理后台 /admin/ 与其他开发者的 AI 立即感知。',
    inputSchema: {
      type: 'object',
      required: ['id', 'title', 'summary', 'apiContract'],
      properties: {
        id: { type: 'string', description: '小写英文连字符唯一标识，如 exam-entry-window' },
        module: { type: 'string', description: '模块标识，如 exams' },
        moduleLabel: { type: 'string', description: '模块中文名，如 在线考试' },
        title: { type: 'string', description: '未同步功能标题' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'] },
        summary: { type: 'string', description: '功能背景与当前 Web/App 隔离边界说明' },
        webVersionNote: { type: 'string', description: '网页端改动简注或提交号' },
        targetAppVersion: { type: 'string', description: '计划同步的目标 App 版本，如 1.0.7' },
        apiContract: { type: 'string', description: '后端接口路径、请求参数、响应字段与错误码契约' },
        webFiles: { type: 'array', items: { type: 'string' }, description: '可参考的网页端与后端文件路径列表' },
        appSyncChecklist: { type: 'array', items: { type: 'string' }, description: 'App 端完成同步所需的具体步骤清单' },
        upsert: { type: 'boolean', description: '若 ID 已存在是否更新契约说明（默认 true）' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const feature = registerAppSyncFeature(
        { ...args, upsert: args.upsert !== false },
        { actorName: ctx.developer.name, source: 'mcp' },
      );
      return { feature };
    },
  },
  {
    name: 'dev_sync_claim_feature',
    scope: 'dev-sync:write',
    description: '在 AI 开始编写某项未同步 App 功能前主动调用以认领任务（置为 in_progress），防止多位开发者的 AI 同时重复编写同一功能。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '要认领的功能标识 ID' },
        agentLabel: { type: 'string', description: '可选：AI 客户端标识（如 Codex / Claude Code / Antigravity）' },
        note: { type: 'string', description: '可选：当前同步分支或备注' },
        force: { type: 'boolean', description: '若已被他人认领，是否强制接手（默认 false）' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const agent = args.agentLabel ? ` (${String(args.agentLabel).trim().slice(0, 32)})` : '';
      const claimant = `${ctx.developer.name}${agent}`;
      const feature = claimAppSyncFeature(args.id, {
        claimedBy: claimant,
        note: args.note || '',
        force: Boolean(args.force),
      });
      return { feature };
    },
  },
  {
    name: 'dev_sync_complete_feature',
    scope: 'dev-sync:write',
    description: '完成 App 端代码同步与验证后调用，将功能标记为 synced（已同步至 App），管理后台待同步告警将自动消解。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '已完成同步的功能标识 ID' },
        syncedAppVersion: { type: 'string', description: '已包含该功能的 App 版本号，如 1.0.7' },
        note: { type: 'string', description: '同步实现与测试验证说明' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const feature = completeAppSyncFeature(args.id, {
        syncedBy: ctx.developer.name,
        syncedAppVersion: args.syncedAppVersion || '',
        note: args.note || '',
      });
      return { feature };
    },
  },
  {
    name: 'dev_sync_update_feature',
    scope: 'dev-sync:write',
    description: '更新已有 App 待同步条目的契约说明、检查项或重新打开为 pending_app。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['pending_app', 'in_progress', 'synced'] },
        priority: { type: 'string', enum: ['high', 'medium', 'low'] },
        title: { type: 'string' },
        summary: { type: 'string' },
        targetAppVersion: { type: 'string' },
        syncedAppVersion: { type: 'string' },
        apiContract: { type: 'string' },
        webFiles: { type: 'array', items: { type: 'string' } },
        appSyncChecklist: { type: 'array', items: { type: 'string' } },
        syncNote: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute(ctx, rawArgs) {
      const args = assertObjectArgs(rawArgs);
      const { id, ...patch } = args;
      const feature = updateAppSyncFeature(id, patch, { actorName: ctx.developer.name });
      return { feature };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map(tool => [tool.name, tool]));

function sendRpc(res, id, result) {
  json(res, { jsonrpc: '2.0', id: id ?? null, result }, 200);
}

function sendRpcError(res, id, code, message, status = 200) {
  json(res, { jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);
}

export async function handleAppSyncMcp(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Authorization');

  const reqOrigin = req.headers.origin;
  if (reqOrigin && reqOrigin !== requestOrigin().origin) {
    fail(403, '禁止跨站来源访问研发同步 MCP 接口。');
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    fail(405, '研发同步 MCP 端点仅支持 POST JSON-RPC 2.0 请求。');
  }

  const ip = req.socket?.remoteAddress || 'unknown';
  const ctx = authenticateAppSyncMcp(req, res, ip);

  let payload;
  try {
    payload = await body(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) throw error;
    return sendRpcError(res, null, -32700, 'JSON-RPC 请求体解析失败。', 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return sendRpcError(res, payload?.id ?? null, -32600, '无效的 JSON-RPC 2.0 请求。', 400);
  }

  const hasId = Object.hasOwn(payload, 'id') && payload.id !== undefined;
  const id = payload.id;
  const method = payload.method;

  if (!hasId || method.startsWith('notifications/')) {
    res.writeHead(202).end();
    return;
  }

  if (method === 'initialize') {
    const requested = typeof payload.params?.protocolVersion === 'string' ? payload.params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    recordAudit(ctx.tokenId, ctx.developer.id, method, '', 'ok', `protocol=${protocolVersion}`, ip);
    return sendRpc(res, id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'gitpolar-dev-sync-mcp', version: '1.0.0' },
      instructions: 'Gitpolar 跨开发者 AI 协同服务（Web 已上线未同步 App 功能追踪）。开发 App 前请先调用 dev_sync_list_features 检查未同步项，开写前调用 dev_sync_claim_feature 认领防撞车，完成后调用 dev_sync_complete_feature；只升级 Web 暂不同步 App 时请调用 dev_sync_register_feature 登记。',
    });
  }

  if (method === 'ping') {
    return sendRpc(res, id, {});
  }

  if (method === 'tools/list') {
    const tools = TOOLS
      .filter(tool => ctx.scopes.has(tool.scope))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    recordAudit(ctx.tokenId, ctx.developer.id, method, '', 'ok', `count=${tools.length}`, ip);
    return sendRpc(res, id, { tools });
  }

  if (method === 'tools/call') {
    const toolName = typeof payload.params?.name === 'string' ? payload.params.name : '';
    const tool = TOOL_BY_NAME.get(toolName);
    if (!tool) {
      recordAudit(ctx.tokenId, ctx.developer.id, method, toolName, 'denied', '未知工具', ip);
      return sendRpcError(res, id, -32602, `未知研发同步 MCP 工具：${toolName}`);
    }
    if (!ctx.scopes.has(tool.scope)) {
      const msg = `权限不足：当前 MCP 令牌未授予 ${tool.scope} 权限。`;
      recordAudit(ctx.tokenId, ctx.developer.id, method, toolName, 'denied', msg, ip);
      return sendRpc(res, id, { content: [{ type: 'text', text: msg }], isError: true });
    }
    try {
      const result = await tool.execute(ctx, payload.params?.arguments);
      recordAudit(ctx.tokenId, ctx.developer.id, method, toolName, 'ok', 'success', ip);
      return sendRpc(res, id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      });
    } catch (error) {
      const status = error instanceof HttpError ? (error.status === 403 ? 'denied' : 'error') : 'error';
      const message = error instanceof HttpError ? error.message : '研发同步 MCP 工具执行失败。';
      if (!(error instanceof HttpError)) console.error('app-sync-mcp tool failed:', toolName, error.message);
      recordAudit(ctx.tokenId, ctx.developer.id, method, toolName, status, message, ip);
      return sendRpc(res, id, { content: [{ type: 'text', text: message }], isError: true });
    }
  }

  return sendRpcError(res, id, -32601, `不支持的 MCP 方法：${method}`);
}
