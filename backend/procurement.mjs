import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { unzipSync } from 'fflate';
import { ZipFile } from 'yazl';
import { parseProcurementImport, importLimit, importItemLimit } from './procurement-import.mjs';
import { origin, originAliases, procurementRoot, namespace } from './config.mjs';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { authenticate, body, fail, json, requireOrigin } from './auth.mjs';
import { db, ensureColumn, now } from './store.mjs';
import { procurementMembership, rosterEnabled } from './procurement-roster.mjs';
import { canManageDuties, requireRoleMember, roleMemberList } from './team-permissions.mjs';
import { categories, disciplineIds, itemCategory, knownCategory } from './procurement-categories.mjs';
import { makeProcurementReport, reportTypes } from './procurement-reports.mjs';

import { quoteWorkflow, activeLine, quoteJoin, quoteFields, itemReturnJoin, itemReturnFields, revisionSource, orderable } from './procurement-quotes.mjs';
import {
  attachLogisticsToDetail, attachLogisticsToRequests, attachLogisticsToWorkbenchItems,
  createLogisticsController, extractPickupFromText,
  logisticsStageLabels, logisticsStages, reconcileSyncedPackages, syncRequestOrderParcel
} from './procurement-logistics.mjs';
const canQuote = user => isChief(user) || Boolean(user.superAdmin);
const quotes = quoteWorkflow({canQuote,requestHeader,logEvent,text});
const logistics = createLogisticsController({
  isChief, isCainiaoManager, leadsTeam, canManageWarehouse, requestHeader, detail, listRequests, logEvent,
  loadItemImagesMap,
  runTransaction: fn => transaction(fn, true),
});
export const startCainiaoAutoSync = () => logistics.startBackgroundAutoSyncLoop();
const roles = ['member', 'lead', 'buyer', 'storekeeper'];
const states = ['draft', 'submitted', 'rejected', 'approved', 'ordered', 'received', 'stocked'];
const fileDirectory = join(procurementRoot, 'files');
const thumbDirectory = join(procurementRoot, 'thumbs');
const fileLimit = 64 * 1024 * 1024;
const imageLimit = 16 * 1024 * 1024;
const thumbLimit = 512 * 1024;
const maxQuantity = 1_000_000;
const maxImagesPerItem = 10;
const maxImagesPerRequest = 10;
const imageExtensions = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const TRASH_RETENTION_DAYS = 30;
const trashRetentionMs = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const trashCleanupIntervalMs = 60 * 60 * 1000;

const stockColumns = `
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, spec TEXT NOT NULL, unit TEXT NOT NULL,
  location TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL, category TEXT NOT NULL,
  UNIQUE(kind,name,spec,unit,location,category)`;

db.function('pc_category', {deterministic:true}, (category, kind, process) => itemCategory({category, kind, process}));
const categorySql = alias => `pc_category(${alias}.category,${alias}.kind,${alias}.process)`;

// Receipts are also the Feishu outbox. Only their four delivery fields can be updated.
db.exec(`
  CREATE TABLE IF NOT EXISTS pc_teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE
  );
  INSERT INTO pc_teams(id,name) VALUES('mechanical','机械组') ON CONFLICT(id) DO NOTHING;
  -- 无归属的成员也能保存草稿，正式提交前重新核验所属组。
  INSERT OR IGNORE INTO pc_teams(id,name) VALUES('','');
  CREATE TABLE IF NOT EXISTS pc_assignments (
    user_id INTEGER NOT NULL REFERENCES users(id), team_id TEXT NOT NULL REFERENCES pc_teams(id),
    role TEXT NOT NULL CHECK(role IN ('member','lead','buyer','storekeeper')), PRIMARY KEY(user_id,team_id)
  );
  CREATE TABLE IF NOT EXISTS pc_routing (
    id INTEGER PRIMARY KEY CHECK(id=1), chief_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  INSERT OR IGNORE INTO pc_routing(id,chief_user_id)
    VALUES(1,NULL);
  CREATE TABLE IF NOT EXISTS pc_chiefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ''
  );
  INSERT OR IGNORE INTO pc_chiefs(user_id, created_at)
    SELECT chief_user_id, datetime('now') FROM pc_routing WHERE id=1 AND chief_user_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS pc_cainiao_managers (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS pc_requests (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, team_id TEXT NOT NULL REFERENCES pc_teams(id),
    applicant_id INTEGER NOT NULL REFERENCES users(id), notes TEXT NOT NULL, state TEXT NOT NULL
      CHECK(state IN ('draft','submitted','rejected','approved','ordered','received','stocked')),
    order_reference TEXT NOT NULL DEFAULT '', tracking_number TEXT NOT NULL DEFAULT '', supplier TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pc_requests_team_state ON pc_requests(team_id,state);
  CREATE INDEX IF NOT EXISTS pc_requests_owner ON pc_requests(applicant_id);
  CREATE TABLE IF NOT EXISTS pc_files (
    id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 67108864), sha256 TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pc_items (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES pc_requests(id), ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('standard','machining')), name TEXT NOT NULL, spec TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), unit TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0), url TEXT NOT NULL,
    material TEXT NOT NULL, process TEXT NOT NULL, file_id TEXT REFERENCES pc_files(id),
    drawing_file_id TEXT REFERENCES pc_files(id), threads TEXT NOT NULL, UNIQUE(request_id,ordinal)
  );
  CREATE INDEX IF NOT EXISTS pc_items_model ON pc_items(file_id) WHERE file_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS pc_items_drawing ON pc_items(drawing_file_id) WHERE drawing_file_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS pc_item_images (
    item_id TEXT NOT NULL REFERENCES pc_items(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL REFERENCES pc_files(id),
    ordinal INTEGER NOT NULL,
    PRIMARY KEY(item_id, ordinal),
    UNIQUE(item_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS pc_item_images_file ON pc_item_images(file_id);
  CREATE TABLE IF NOT EXISTS pc_request_images (
    request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL REFERENCES pc_files(id),
    ordinal INTEGER NOT NULL,
    PRIMARY KEY(request_id, ordinal),
    UNIQUE(request_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS pc_request_images_file ON pc_request_images(file_id);
  CREATE TABLE IF NOT EXISTS pc_pending_file_deletes (
    file_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pc_events (
    id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES pc_requests(id), action TEXT NOT NULL,
    actor_id INTEGER NOT NULL REFERENCES users(id), actor_name TEXT NOT NULL, note TEXT NOT NULL,
    admin_override INTEGER NOT NULL CHECK(admin_override IN (0,1)), created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pc_events_request ON pc_events(request_id,id);
  CREATE TRIGGER IF NOT EXISTS pc_events_no_edit BEFORE UPDATE ON pc_events
    BEGIN SELECT RAISE(ABORT,'Procurement events are immutable'); END;
  CREATE TABLE IF NOT EXISTS pc_inventory (${stockColumns});
  CREATE TABLE IF NOT EXISTS pc_stock_receipts (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES pc_requests(id), item_id TEXT NOT NULL UNIQUE REFERENCES pc_items(id),
    kind TEXT NOT NULL, item_name TEXT NOT NULL, spec TEXT NOT NULL, unit TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), location TEXT NOT NULL,
    actor_id INTEGER NOT NULL REFERENCES users(id), actor_name TEXT NOT NULL, created_at TEXT NOT NULL,
    feishu_status TEXT NOT NULL DEFAULT 'pending' CHECK(feishu_status IN ('pending','synced','failed')),
    feishu_record_id TEXT, feishu_error TEXT, feishu_synced_at TEXT
  );
  CREATE INDEX IF NOT EXISTS pc_receipts_delivery ON pc_stock_receipts(feishu_status,created_at);
  CREATE INDEX IF NOT EXISTS pc_receipts_request ON pc_stock_receipts(request_id,created_at);
  CREATE TRIGGER IF NOT EXISTS pc_receipts_no_edit BEFORE UPDATE OF
    id,request_id,item_id,kind,item_name,spec,unit,quantity,location,actor_id,actor_name,created_at ON pc_stock_receipts
    BEGIN SELECT RAISE(ABORT,'Stock receipt contents are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS pc_receipts_no_delete BEFORE DELETE ON pc_stock_receipts
    BEGIN SELECT RAISE(ABORT,'Stock receipts are immutable'); END;
  CREATE TABLE IF NOT EXISTS warehouse_photos (
    receipt_id TEXT PRIMARY KEY REFERENCES pc_stock_receipts(id), jpeg BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS warehouse_photo_files (
    receipt_id TEXT PRIMARY KEY REFERENCES pc_stock_receipts(id)
  );
`);

ensureColumn('pc_items', 'plain_holes', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('pc_items', 'category', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_items', 'discipline', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_items', 'vendor', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_items', 'archive_file_id', 'TEXT REFERENCES pc_files(id)');
ensureColumn('pc_items', 'meta', "TEXT NOT NULL DEFAULT '{}'");
ensureColumn('pc_items', 'note', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_files', 'dimensions', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_files', 'has_thumb', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('pc_files', 'mime_type', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_requests', 'trashed_at', 'TEXT');
ensureColumn('pc_requests', 'trashed_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
ensureColumn('pc_requests', 'trashed_by_name', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_requests', 'trash_type', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_requests', 'trash_reason', "TEXT NOT NULL DEFAULT ''");
ensureColumn('pc_requests', 'superseded_by_id', 'TEXT REFERENCES pc_requests(id) ON DELETE SET NULL');
db.exec(`
  CREATE INDEX IF NOT EXISTS pc_items_archive ON pc_items(archive_file_id) WHERE archive_file_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS pc_requests_trashed ON pc_requests(trashed_at) WHERE trashed_at IS NOT NULL;
`);
function ensureProcurementTriggers() {
  const expected = [
    'pc_frozen_items_insert', 'pc_frozen_items_update', 'pc_frozen_items_delete',
    'pc_frozen_item_images_insert', 'pc_frozen_item_images_update', 'pc_frozen_item_images_delete',
    'pc_frozen_request_images_insert', 'pc_frozen_request_images_update', 'pc_frozen_request_images_delete',
    'pc_events_no_delete',
  ];
  const upToDate = () => {
    const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN (" + expected.map(() => '?').join(',') + ')').all(...expected);
    return rows.length === expected.length && rows.every(r => String(r.sql || '').includes('trashed_at'));
  };
  if (upToDate()) return;
  transaction(() => {
    if (upToDate()) return;
    db.exec(`
      DROP TRIGGER IF EXISTS pc_frozen_items_insert;
      DROP TRIGGER IF EXISTS pc_frozen_items_update;
      DROP TRIGGER IF EXISTS pc_frozen_items_delete;
      DROP TRIGGER IF EXISTS pc_frozen_item_images_insert;
      DROP TRIGGER IF EXISTS pc_frozen_item_images_update;
      DROP TRIGGER IF EXISTS pc_frozen_item_images_delete;
      DROP TRIGGER IF EXISTS pc_frozen_request_images_insert;
      DROP TRIGGER IF EXISTS pc_frozen_request_images_update;
      DROP TRIGGER IF EXISTS pc_frozen_request_images_delete;
      DROP TRIGGER IF EXISTS pc_events_no_delete;
      CREATE TRIGGER pc_frozen_items_insert BEFORE INSERT ON pc_items
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id=NEW.request_id AND (trashed_at IS NOT NULL OR state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request items are immutable'); END;
      CREATE TRIGGER pc_frozen_items_update BEFORE UPDATE ON pc_items
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id IN (OLD.request_id,NEW.request_id) AND (trashed_at IS NOT NULL OR state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request items are immutable'); END;
      CREATE TRIGGER pc_frozen_items_delete BEFORE DELETE ON pc_items
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id=OLD.request_id AND trashed_at IS NULL AND state NOT IN ('draft','rejected'))
        BEGIN SELECT RAISE(ABORT,'Submitted request items are immutable'); END;
      CREATE TRIGGER pc_frozen_item_images_insert BEFORE INSERT ON pc_item_images
        WHEN EXISTS (SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id WHERE i.id=NEW.item_id AND (r.trashed_at IS NOT NULL OR r.state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_frozen_item_images_update BEFORE UPDATE ON pc_item_images
        WHEN EXISTS (SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id WHERE i.id IN (OLD.item_id,NEW.item_id) AND (r.trashed_at IS NOT NULL OR r.state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_frozen_item_images_delete BEFORE DELETE ON pc_item_images
        WHEN EXISTS (SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id WHERE i.id=OLD.item_id AND r.trashed_at IS NULL AND r.state NOT IN ('draft','rejected'))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_frozen_request_images_insert BEFORE INSERT ON pc_request_images
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id=NEW.request_id AND (trashed_at IS NOT NULL OR state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_frozen_request_images_update BEFORE UPDATE ON pc_request_images
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id IN (OLD.request_id,NEW.request_id) AND (trashed_at IS NOT NULL OR state NOT IN ('draft','rejected')))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_frozen_request_images_delete BEFORE DELETE ON pc_request_images
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id=OLD.request_id AND trashed_at IS NULL AND state NOT IN ('draft','rejected'))
        BEGIN SELECT RAISE(ABORT,'Submitted request images are immutable'); END;
      CREATE TRIGGER pc_events_no_delete BEFORE DELETE ON pc_events
        WHEN EXISTS (SELECT 1 FROM pc_requests WHERE id=OLD.request_id AND trashed_at IS NULL)
        BEGIN SELECT RAISE(ABORT,'Procurement events are immutable'); END;
    `);
  });
}
ensureProcurementTriggers();
migrateInventoryCategories();
reconcileSyncedPackages();

function migrateInventoryCategories() {
  const current = () => db.prepare("PRAGMA table_info(pc_inventory)").all().some(col => col.name === 'category');
  if (current()) return;
  transaction(() => {
    if (current()) return;
    db.exec(`CREATE TABLE pc_inventory_by_category (${stockColumns})`);
    const insert = db.prepare('INSERT INTO pc_inventory_by_category(id,kind,name,spec,unit,location,quantity,updated_at,category) VALUES(?,?,?,?,?,?,?,?,?)');
    const split = db.prepare(`SELECT ${categorySql('i')} AS category,SUM(s.quantity) AS quantity,MAX(s.created_at) AS updatedAt
      FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
      WHERE s.kind=? AND s.item_name=? AND s.spec=? AND s.unit=? AND s.location=? GROUP BY 1 ORDER BY 1`);
    for (const row of db.prepare('SELECT * FROM pc_inventory').iterate()) {
      const key = [row.kind,row.name,row.spec,row.unit,row.location];
      let parts = split.all(...key);
      // 无完整凭证的旧余额只能沿用原分类与数量。
      if (parts.reduce((sum, part) => sum + part.quantity, 0) !== row.quantity) {
        parts = [{category:itemCategory(row),quantity:row.quantity,updatedAt:row.updated_at}];
      }
      parts.forEach((part, index) => insert.run(index ? randomUUID() : row.id, ...key, part.quantity, part.updatedAt, part.category));
    }
    db.exec('DROP TABLE pc_inventory; ALTER TABLE pc_inventory_by_category RENAME TO pc_inventory');
  });
}

export function transaction(work, write = true) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work(); // Synchronous until COMMIT, including permissions and state checks.
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function account(req) {
  const auth = authenticate(req, {includePersonal:true});
  if (!auth?.user) fail(401, '请先登录 gitpolar。');
  if (req.method !== 'GET' && !auth.token) requireOrigin(req);
  const membership = req.procurementIdentity?.id === auth.user.id ? req.procurementIdentity.membership : null;
  return {...auth.user, membership};
}

function managerOnly(user) {
  if (!canManageDuties(user)) fail(403, '只有超级管理员可以设置车组和采购职责。');
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${label}须为对象。`);
  return value;
}

function text(value, label, limit, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(400, `${label}须为文本。`);
  const result = value.trim();
  if (result.length > limit || (required && !result) || result.includes('\0')) fail(400, `${label}无效。`);
  return result;
}

function integer(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, `${label}超出范围或不是整数。`);
  return value;
}

function teamExists(teamId) {
  if (!db.prepare('SELECT 1 FROM pc_teams WHERE id=?').get(teamId)) fail(404, '找不到采购团队。');
}

export function myRoles(user) {
  const assigned = db.prepare("SELECT team_id AS teamId,role FROM pc_assignments WHERE user_id=? AND role<>'buyer' ORDER BY team_id").all(user.id);
  if (rosterEnabled) {
    return [...(user.membership?.teamIds || []).map(teamId => ({teamId,role:'member'})),
      ...assigned.filter(row => row.role === 'lead' || row.role === 'storekeeper')];
  }
  return assigned;
}

// 普通组员只能发本组采购；组长和管理员可向任意车组发起采购，未显式指定车组时优先沿用本人所属组。
function canSubmitAnyTeam(user, roles = myRoles(user)) {
  return Boolean(user.superAdmin || (user.role === 'admin' && !user.personalOnly) || roles.some(r => r.role === 'lead'));
}

function applicantTeam(user, requested, submitting = false) {
  const roles = myRoles(user);
  const ownTeams = [...new Set(roles.filter(r => !rosterEnabled || ['member', 'lead'].includes(r.role)).map(r => r.teamId))];
  const anyTeam = canSubmitAnyTeam(user, roles);
  const allowedTeams = anyTeam
    ? db.prepare("SELECT id FROM pc_teams WHERE id<>''").all().map(t => t.id)
    : ownTeams;
  if (requested && !allowedTeams.includes(requested)) {
    fail(403, anyTeam ? '找不到目标采购车组。' : '组员只能提交本组采购申请，跨组采购请由组长或管理员发起。');
  }
  if (requested) return requested;
  if (allowedTeams.length === 1) return allowedTeams[0];
  if (ownTeams.length === 1) return ownTeams[0];
  if (submitting) fail(409, allowedTeams.length ? '请选择要提交采购的车组。' :
    user.membership?.notice || '尚未匹配到所属组，请联系管理员核对成员归属。');
  return '';
}

function manualChiefs() {
  return db.prepare(`SELECT u.id AS userId, u.username, COALESCE(NULLIF(u.display_name,''),u.username) AS name
    FROM pc_chiefs c JOIN users u ON u.id=c.user_id
    ORDER BY name, u.id`).all();
}

function manualChief() {
  return manualChiefs()[0] || null;
}

function chiefNamesText() {
  return manualChiefs().map(c => c.name).join('、');
}

function syncLegacyChiefRouting() {
  const first = manualChief();
  db.prepare('UPDATE pc_routing SET chief_user_id=? WHERE id=1').run(first ? first.userId : null);
}

function leadsTeam(userId,teamId) {
  return Boolean(db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND team_id=? AND role='lead'").get(userId,teamId));
}

function reviewLeads(teamId) {
  return db.prepare(`SELECT u.id,COALESCE(NULLIF(u.display_name,''),u.username) AS name
    FROM pc_assignments a JOIN users u ON u.id=a.user_id WHERE a.team_id=? AND a.role='lead'
    ORDER BY name,u.id`).all(teamId);
}

export function isChief(user) {
  if (!user?.id) return false;
  return Boolean(db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=? LIMIT 1').get(user.id));
}

function setChief(user, input) {
  managerOnly(user);
  const id = input.userId === null ? null : integer(input.userId, '账号 ID', 1);
  if (id !== null) requireRoleMember(id);
  if (Object.hasOwn(input,'previousUserId')) {
    const prev = input.previousUserId;
    if (prev === null ? manualChiefs().length > 0 : !db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(prev)) {
      fail(409,'采购总负责人已变更，请刷新后再操作。');
    }
  }
  db.prepare('DELETE FROM pc_chiefs').run();
  if (id !== null) {
    db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(id, now());
  }
  syncLegacyChiefRouting();
  return {chief:manualChief(), chiefs:manualChiefs()};
}

function addChief(user, input) {
  managerOnly(user);
  const id = integer(input.userId, '账号 ID', 1);
  requireRoleMember(id);
  if (db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(id)) {
    fail(409, '这位成员已经是全队采购负责人。');
  }
  db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(id, now());
  syncLegacyChiefRouting();
  return {chief:manualChief(), chiefs:manualChiefs()};
}

function changeChief(user, input) {
  managerOnly(user);
  const previousUserId = integer(input.previousUserId, '原负责人 ID', 1);
  const userId = integer(input.userId, '新负责人 ID', 1);
  requireRoleMember(userId);
  if (!db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(previousUserId)) {
    fail(409, '原采购负责人任命已变更，请刷新后再操作。');
  }
  if (previousUserId !== userId) {
    if (db.prepare('SELECT 1 FROM pc_chiefs WHERE user_id=?').get(userId)) {
      fail(409, '这位成员已经是全队采购负责人。');
    }
    db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(previousUserId);
    db.prepare('INSERT INTO pc_chiefs(user_id, created_at) VALUES(?, ?)').run(userId, now());
    syncLegacyChiefRouting();
  }
  return {chief:manualChief(), chiefs:manualChiefs()};
}

function removeChief(user, input) {
  managerOnly(user);
  const userId = integer(input.userId, '账号 ID', 1);
  const removed = db.prepare('DELETE FROM pc_chiefs WHERE user_id=?').run(userId).changes > 0;
  syncLegacyChiefRouting();
  return {removed, chief:manualChief(), chiefs:manualChiefs()};
}

function manualCainiaoManagers() {
  return db.prepare(`SELECT u.id AS userId, u.username, COALESCE(NULLIF(u.display_name,''),u.username) AS name
    FROM pc_cainiao_managers c JOIN users u ON u.id=c.user_id
    ORDER BY name, u.id`).all();
}

function manualCainiaoManager() {
  return manualCainiaoManagers()[0] || null;
}

export function isCainiaoManager(user) {
  if (!user?.id) return false;
  return Boolean(db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=? LIMIT 1').get(user.id));
}

function setCainiaoManager(user, input) {
  managerOnly(user);
  const id = input.userId === null ? null : integer(input.userId, '账号 ID', 1);
  if (id !== null) requireRoleMember(id);
  if (Object.hasOwn(input, 'previousUserId')) {
    const prev = input.previousUserId;
    if (prev === null ? manualCainiaoManagers().length > 0 : !db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(prev)) {
      fail(409, '菜鸟驿站负责人任命已变更，请刷新后再操作。');
    }
  }
  db.prepare('DELETE FROM pc_cainiao_managers').run();
  if (id !== null) {
    db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(id, now());
  }
  reconcileSyncedPackages();
  return {cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers()};
}

function addCainiaoManager(user, input) {
  managerOnly(user);
  const id = integer(input.userId, '账号 ID', 1);
  requireRoleMember(id);
  if (db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(id)) {
    fail(409, '这位成员已经是菜鸟驿站负责人。');
  }
  db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(id, now());
  reconcileSyncedPackages();
  return {cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers()};
}

function changeCainiaoManager(user, input) {
  managerOnly(user);
  const previousUserId = integer(input.previousUserId, '原负责人 ID', 1);
  const userId = integer(input.userId, '新负责人 ID', 1);
  requireRoleMember(userId);
  if (!db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(previousUserId)) {
    fail(409, '原菜鸟驿站负责人任命已变更，请刷新后再操作。');
  }
  if (previousUserId !== userId) {
    if (db.prepare('SELECT 1 FROM pc_cainiao_managers WHERE user_id=?').get(userId)) {
      fail(409, '这位成员已经是菜鸟驿站负责人。');
    }
    db.prepare('DELETE FROM pc_cainiao_managers WHERE user_id=?').run(previousUserId);
    db.prepare('INSERT INTO pc_cainiao_managers(user_id, created_at) VALUES(?, ?)').run(userId, now());
    reconcileSyncedPackages();
  }
  return {cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers()};
}

function removeCainiaoManager(user, input) {
  managerOnly(user);
  const userId = integer(input.userId, '账号 ID', 1);
  const removed = db.prepare('DELETE FROM pc_cainiao_managers WHERE user_id=?').run(userId).changes > 0;
  if (removed) reconcileSyncedPackages();
  return {removed, cainiaoManager: manualCainiaoManager(), cainiaoManagers: manualCainiaoManagers()};
}

export function canManageWarehouse(user) {
  if (!user) return false;
  return (user.role === 'admin' && !user.personalOnly) || Boolean(db.prepare("SELECT 1 FROM pc_assignments WHERE user_id=? AND role='storekeeper' LIMIT 1").get(user.id));
}

// 两个工作区只共享当前账号的导航权限与待办数。
export function procurementNavigation(user, roles = myRoles(user), chief = isChief(user), cainiao = isCainiaoManager(user)) {
  const pendingCount = db.prepare('SELECT COUNT(*) AS count FROM pc_requests r' + pendingWhere)
    .get(...pendingBindings(user, chief)).count;
  const trashCount = db.prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`)
    .get(scope(user)).count;
  return {
    namespace, user:{id:user.id, username:user.username}, pendingCount, trashCount, manageDuties:canManageDuties(user),
    procurementChief: Boolean(chief),
    cainiaoManager: Boolean(cainiao),
    canViewReports:chief || (user.role === 'admin' && !user.personalOnly) || roles.some(row => row.role === 'lead'),
  };
}

function listRevocableRequests(user) {
  const rows = db.prepare(`SELECT r.id,r.title,r.state,r.team_id AS teamId,t.name AS teamName,
    r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
    r.order_reference AS orderReference,r.tracking_number AS trackingNumber,r.created_at AS createdAt,r.updated_at AS updatedAt,
    (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id) AS itemCount
    ${summaryFrom}
    WHERE r.trashed_at IS NULL AND r.applicant_id=$uid AND r.state IN ('draft','rejected','submitted','approved')
    ORDER BY r.updated_at DESC,r.rowid DESC LIMIT 30`).all({$uid: user.id});
  return rows.filter(row => checkTrashable(user, row).ok).map(({id,title,state,teamId,teamName,itemCount,createdAt,updatedAt}) => ({
    id, title, state, teamId, teamName, itemCount, createdAt, updatedAt
  }));
}

function meta(user) {
  const projectManager = user.role === 'admin' && !user.personalOnly;
  const roles = myRoles(user), procurementChief = isChief(user), cainiaoManager = isCainiaoManager(user);
  if (cainiaoManager) logistics.maybeAutoSyncOnVisit(user);
  const navigation = procurementNavigation(user, roles, procurementChief, cainiaoManager);
  const assignments = db.prepare(`SELECT a.user_id AS userId,u.username,COALESCE(NULLIF(u.display_name,''),u.username) AS name,
    a.team_id AS teamId,t.name AS teamName,a.role
    FROM pc_assignments a JOIN users u ON u.id=a.user_id JOIN pc_teams t ON t.id=a.team_id
    WHERE a.role<>'buyer' ORDER BY t.name,u.username`).all();
  const leads = assignments.filter(a => a.role === 'lead');
  const chiefs = manualChiefs();
  const cainiaoManagers = manualCainiaoManagers();
  return {
    ...navigation, user, projectManager, teams: db.prepare("SELECT id,name FROM pc_teams WHERE id<>'' ORDER BY name,id").all(),
    assignments:navigation.manageDuties ? assignments : assignments.filter(a => a.userId === user.id), myRoles: roles, states,
    logisticsStages, logisticsStageLabels,
    rosterEnabled, membership:user.membership, procurementChief, chief:chiefs[0] || null, chiefs,
    cainiaoManager, cainiaoPrincipal:cainiaoManagers[0] || null, cainiaoManagers,
    leads:leads.map(({teamId,userId,name}) => ({teamId,userId,name})),
    canSeeInventory:!user.personalOnly || canManageWarehouse(user),
    revocableRequests: listRevocableRequests(user),
    trashRetentionDays: TRASH_RETENTION_DAYS,
    users: navigation.manageDuties ? roleMemberList() : []
  };
}

function createTeam(user, input) {
  managerOnly(user);
  if (rosterEnabled) fail(409,'分组来自飞书，请在通讯录或人员表中维护。');
  const id = input.id == null ? randomUUID() : text(input.id, '团队 ID', 64, true);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) fail(400, '团队 ID 请使用小写字母、数字、短横线或下划线。');
  const name = text(input.name, '团队名称', 100, true);
  if (db.prepare('SELECT 1 FROM pc_teams WHERE id=? OR name=?').get(id, name)) fail(409, '团队 ID 或名称已存在。');
  db.prepare('INSERT INTO pc_teams(id,name) VALUES(?,?)').run(id, name);
  return {team: {id, name}};
}

function assign(user, input) {
  managerOnly(user);
  const teamId = text(input.teamId, '团队 ID', 64, true);
  const userId = integer(input.userId, '账号 ID', 1);
  if (!roles.includes(input.role)) fail(400, '未知采购角色。');
  teamExists(teamId);
  if (input.role === 'buyer') {
    setChief(user,input);
    return {ok:true};
  }
  requireRoleMember(userId);
  if (Object.hasOwn(input,'previousRole')) {
    const current = db.prepare("SELECT role FROM pc_assignments WHERE user_id=? AND team_id=? AND role IN ('lead','storekeeper') ORDER BY role LIMIT 1").get(userId,teamId)?.role ?? null;
    if (current !== input.previousRole && current !== input.role) fail(409,'此人在该车组的职责已变更，请刷新后再操作。');
  }
  db.prepare(`INSERT INTO pc_assignments(user_id,team_id,role) VALUES(?,?,?)
    ON CONFLICT(user_id,team_id) DO UPDATE SET role=excluded.role`).run(userId, teamId, input.role);
  return {ok: true};
}

function removeAssignment(user, input) {
  managerOnly(user);
  const userId = integer(input.userId,'账号 ID',1);
  const teamId = text(input.teamId,'团队 ID',64,true);
  if (!['lead','storekeeper'].includes(input.role)) fail(400,'请选择要删除的组长或库管职责。');
  // 按原职责删除，避免旧页面误删管理员后来为此人设置的新职责。
  const result = db.prepare('DELETE FROM pc_assignments WHERE user_id=? AND team_id=? AND role=?').run(userId,teamId,input.role);
  return {removed:result.changes > 0};
}

// 旧任命撤销与新任命写入共用采购写事务，交接失败时保留原负责人。
function changeTeamLeader(user, input) {
  const oldDuty = {teamId:input.previousTeamId,userId:input.previousUserId,role:'lead'};
  if (!removeAssignment(user,oldDuty).removed) fail(409,'这条任命已经变更，请刷新名单。');
  const teamId = text(input.teamId,'团队 ID',64,true);
  const userId = integer(input.userId,'账号 ID',1);
  if (leadsTeam(userId,teamId)) {
    fail(409,'这位成员已经是该车组的负责人。');
  }
  return assign(user,{teamId,userId,role:'lead',previousRole:input.previousRole ?? null});
}

// The same predicate governs request lists, details, transitions and attached-file downloads.
const visibleScope = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR EXISTS (
  SELECT 1 FROM pc_assignments a WHERE a.user_id=$uid AND
    ((a.role='lead' AND a.team_id=r.team_id) OR
     (a.role='storekeeper' AND r.state IN ('approved','ordered','received','stocked')))))`;
const visible = `(r.trashed_at IS NULL AND ${visibleScope})`;
const visibleTrashed = `(r.trashed_at IS NOT NULL AND ${visibleScope})`;
const scope = user => ({$uid:user.id, $pm:Number(user.role === 'admin' && !user.personalOnly),
  $chief:Number(isChief(user)), $cainiao:Number(isCainiaoManager(user))});
const summaryFields = (lineFilter = '') => `r.id,r.title,r.team_id AS teamId,t.name AS teamName,r.state,
  r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,
  r.created_at AS createdAt,r.updated_at AS updatedAt,
  r.trashed_at AS trashedAt,r.trashed_by AS trashedBy,r.trashed_by_name AS trashedByName,
  r.trash_type AS trashType,r.trash_reason AS trashReason,r.superseded_by_id AS supersededById,
  (SELECT COALESCE(SUM(i.quantity*i.unit_price_cents),0) FROM pc_items i WHERE i.request_id=r.id${lineFilter} AND ${activeLine}) AS totalCents,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${lineFilter} AND ${activeLine}) AS activeItemCount,
  (SELECT COUNT(*) FROM pc_items i JOIN pc_stock_receipts s ON s.item_id=i.id WHERE i.request_id=r.id${lineFilter} AND ${activeLine}) AS stockedItemCount,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${lineFilter} AND (EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') OR EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id))) AS returnedItemCount,
  (SELECT COUNT(*) FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id AND q.state IN ('pending','issue') WHERE i.request_id=r.id${lineFilter}) AS quotePendingCount,
  (SELECT e.action FROM pc_events e WHERE e.request_id=r.id AND e.action IN ('reject','chiefReject','orderReject','item_return') ORDER BY e.id DESC LIMIT 1) AS lastEventAction,
  (SELECT e.actor_name FROM pc_events e WHERE e.request_id=r.id AND e.action IN ('reject','chiefReject','orderReject','item_return') ORDER BY e.id DESC LIMIT 1) AS lastEventActor,
  (SELECT e.note FROM pc_events e WHERE e.request_id=r.id AND e.action IN ('reject','chiefReject','orderReject','item_return') ORDER BY e.id DESC LIMIT 1) AS lastEventNote,
  (SELECT COUNT(*) FROM pc_items i WHERE i.request_id=r.id${lineFilter}) AS itemCount`;
const itemSummaryFields = bindings => summaryFields(' AND '+activeLine+(bindings.$category ? ' AND ' + categorySql('i') + '=$category' : ''));
const summaryFrom = 'FROM pc_requests r JOIN pc_teams t ON t.id=r.team_id JOIN users u ON u.id=r.applicant_id';

const pendingWhere = ` WHERE r.trashed_at IS NULL AND (
    (r.state='submitted' AND ((r.applicant_id<>? AND ?=1) OR EXISTS (
      SELECT 1 FROM pc_assignments a WHERE a.user_id=? AND a.team_id=r.team_id AND a.role='lead'))
      AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine}))
    OR (r.state='approved' AND ?=1 AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine})))`;
const pendingBindings = (user, chief) => [user.id, Number(Boolean(user.superAdmin)), user.id, Number(chief || Boolean(user.superAdmin))];

const SQL_IN_CHUNK = 500;

export function loadItemImagesMap(itemIds) {
  const map = new Map();
  if (!itemIds?.length) return map;
  const uniqueIds = [...new Set(itemIds.filter(Boolean))];
  for (let start = 0; start < uniqueIds.length; start += SQL_IN_CHUNK) {
    const chunk = uniqueIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT im.item_id AS itemId, f.id, f.name, f.size, f.mime_type AS mimeType
      FROM pc_item_images im JOIN pc_files f ON f.id=im.file_id
      WHERE im.item_id IN (${placeholders})
      ORDER BY im.item_id, im.ordinal`).all(...chunk);
    for (const r of rows) {
      if (!map.has(r.itemId)) map.set(r.itemId, []);
      map.get(r.itemId).push({
        id: r.id,
        name: r.name,
        size: r.size,
        mimeType: r.mimeType,
        url: `/api/procurement/files/${r.id}`,
      });
    }
  }
  return map;
}

function loadRequestImagesMap(requestIds) {
  const map = new Map();
  if (!requestIds?.length) return map;
  const uniqueIds = [...new Set(requestIds.filter(Boolean))];
  for (let start = 0; start < uniqueIds.length; start += SQL_IN_CHUNK) {
    const chunk = uniqueIds.slice(start, start + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ri.request_id AS requestId, f.id, f.name, f.size, f.mime_type AS mimeType
      FROM pc_request_images ri JOIN pc_files f ON f.id=ri.file_id
      WHERE ri.request_id IN (${placeholders})
      ORDER BY ri.request_id, ri.ordinal`).all(...chunk);
    for (const r of rows) {
      if (!map.has(r.requestId)) map.set(r.requestId, []);
      map.get(r.requestId).push({
        id: r.id,
        name: r.name,
        size: r.size,
        mimeType: r.mimeType,
        url: `/api/procurement/files/${r.id}`,
      });
    }
  }
  return map;
}

function attachTrashMetadata(row, user = null, nowMs = Date.now()) {
  if (row.trashedAt) {
    const trashedMs = Date.parse(row.trashedAt);
    const expiresMs = Number.isFinite(trashedMs) ? trashedMs + trashRetentionMs : nowMs + trashRetentionMs;
    row.expiresAt = new Date(expiresMs).toISOString();
    row.remainingDays = Math.max(0, Math.ceil((expiresMs - nowMs) / (24 * 60 * 60 * 1000)));
    if (row.supersededById && user) {
      const replacement = db.prepare(`SELECT r.id, r.title FROM pc_requests r WHERE r.id=$id AND ${visibleScope}`)
        .get({...scope(user), $id: row.supersededById});
      if (replacement) {
        row.supersededById = replacement.id;
        row.supersededByTitle = replacement.title;
      } else {
        row.supersededById = null;
        row.supersededByTitle = null;
      }
    } else if (!row.supersededById) {
      row.supersededById = null;
      row.supersededByTitle = null;
    }
  } else {
    row.trashedAt = null;
    row.trashedBy = null;
    row.trashedByName = '';
    row.trashType = '';
    row.trashReason = '';
    row.supersededById = null;
    row.supersededByTitle = null;
    row.expiresAt = null;
    row.remainingDays = null;
  }
  return row;
}

function canManageTrashedRequest(user, request) {
  if (!user || !request) return false;
  return request.applicantId === user.id ||
    leadsTeam(user.id, request.teamId) ||
    isChief(user) ||
    Boolean(user.superAdmin || (user.role === 'admin' && !user.personalOnly));
}

function checkTrashable(user, request) {
  if (!user || !request) return {ok: false, status: 404, message: '找不到采购申请。'};
  if (request.trashedAt) return {ok: false, status: 409, message: '该采购单已在回收站中。'};
  if (request.state === 'stocked' || db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(request.id)) {
    return {ok: false, status: 409, message: '该采购单已有物料拍照入库，无法移入回收站。'};
  }
  if (request.state === 'received') {
    return {ok: false, status: 409, message: '该采购单已确认到货，无法移入回收站。'};
  }
  const isOwner = request.applicantId === user.id;
  const isLead = leadsTeam(user.id, request.teamId);
  const isChiefUser = isChief(user);
  const isAdmin = Boolean(user.superAdmin || (user.role === 'admin' && !user.personalOnly));
  if (request.state === 'ordered') {
    if (!isChiefUser && !isLead && !isAdmin) {
      return {ok: false, status: 403, message: '仅车组组长、采购负责人或管理员可撤销已审批放行的采购单。'};
    }
    const orderRef = request.orderReference ?? db.prepare('SELECT order_reference FROM pc_requests WHERE id=?').get(request.id)?.order_reference ?? '';
    const tracking = request.trackingNumber ?? db.prepare('SELECT tracking_number FROM pc_requests WHERE id=?').get(request.id)?.tracking_number ?? '';
    if (db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(request.id) || orderRef || tracking) {
      return {ok: false, status: 409, message: '该采购单已关联订单或快递包裹，请先移除关联包裹后再撤销。'};
    }
    return {ok: true};
  }
  if (request.state === 'approved') {
    if (!isOwner && !isLead && !isChiefUser && !isAdmin) {
      return {ok: false, status: 403, message: '当前账号无权撤销该采购单。'};
    }
    if (db.prepare("SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? AND q.state IN ('pending','issue') LIMIT 1").get(request.id)) {
      return {ok: false, status: 409, message: '该采购单存在进行中的铨洲报价，请先撤销报价后再移入回收站。'};
    }
    return {ok: true};
  }
  if (request.state === 'draft') {
    if (!isOwner && !isLead && !isAdmin) {
      return {ok: false, status: 403, message: '只有申请人、本组组长和管理员可以撤销草稿。'};
    }
    return {ok: true};
  }
  if (!isOwner && !isLead && !isChiefUser && !isAdmin) {
    return {ok: false, status: 403, message: '当前账号无权撤销该采购单。'};
  }
  return {ok: true};
}

function queryStockSummary(stmt, ...args) {
  const entries = stmt.all(...args);
  return {
    stockActors: entries.map(e => e.name).filter(Boolean),
    lastStockedAt: entries.reduce((latest, e) => (!latest || (e.lastAt && e.lastAt > latest) ? e.lastAt : latest), null),
  };
}

function enrichRequests(rows, withPreview = false, category = '', user = null) {
  if (!rows.length) return rows;
  const leadsByTeam = new Map();
  const chiefName = chiefNamesText();
  const catClause = category ? ` AND ${categorySql('i')}=?` : '';
  const catArgs = category ? [category] : [];
  const stockActorsStmt = db.prepare(`SELECT s.actor_name AS name, MAX(s.created_at) AS lastAt
    FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
    WHERE s.request_id=? AND ${activeLine}${catClause} GROUP BY s.actor_name ORDER BY MIN(s.created_at), MIN(s.rowid)`);
  const previewStmt = withPreview
    ? db.prepare(`SELECT i.id,i.name,i.kind,i.quantity,i.unit,i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,${categorySql('i')} AS category,
        (SELECT im.file_id FROM pc_item_images im WHERE im.item_id=i.id ORDER BY im.ordinal LIMIT 1) AS coverImageId
        FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=?${category ? ` AND ${activeLine}${catClause}` : ''} ORDER BY i.ordinal LIMIT 4`)
    : null;
  const firstStepStmt = withPreview
    ? db.prepare(`SELECT i.file_id AS fileId,COALESCE(f.has_thumb,0) AS hasThumb,i.name FROM pc_items i LEFT JOIN pc_files f ON f.id=i.file_id WHERE i.request_id=? AND i.file_id IS NOT NULL${category ? ` AND ${activeLine}${catClause}` : ''} ORDER BY i.ordinal LIMIT 1`)
    : null;
  const firstItemImageStmt = withPreview
    ? db.prepare(`SELECT im.file_id AS id,f.name,i.name AS itemName FROM pc_items i JOIN pc_item_images im ON im.item_id=i.id JOIN pc_files f ON f.id=im.file_id
        WHERE i.request_id=?${category ? ` AND ${activeLine}${catClause}` : ''} ORDER BY i.ordinal, im.ordinal LIMIT 1`)
    : null;
  const reqImagesMap = loadRequestImagesMap(rows.map(r => r.id));
  const returnedFromMap = new Map();
  if (rows.length) {
    const reqIds = rows.map(r => r.id);
    for (let start = 0; start < reqIds.length; start += SQL_IN_CHUNK) {
      const chunk = reqIds.slice(start, start + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      for (const rf of db.prepare(`SELECT ir.revision_id AS revisionId,ir.item_id AS itemId,ir.reason,ir.source_state AS sourceState,
        ir.actor_name AS actorName,ir.created_at AS createdAt,ir.request_id AS requestId,p.title AS requestTitle
        FROM pc_item_returns ir JOIN pc_requests p ON p.id=ir.request_id WHERE ir.revision_id IN (${placeholders})`).all(...chunk)) {
        returnedFromMap.set(rf.revisionId, rf);
      }
    }
  }
  const nowMs = Date.now();
  for (const row of rows) {
    if (!leadsByTeam.has(row.teamId)) leadsByTeam.set(row.teamId, reviewLeads(row.teamId));
    const teamLeads = leadsByTeam.get(row.teamId);
    row.reviewerIds = teamLeads.map(lead => lead.id);
    row.leads = teamLeads.map(lead => lead.name);
    row.chiefName = chiefName;
    row.returnedFrom = returnedFromMap.get(row.id) || null;
    const reqImgs = reqImagesMap.get(row.id) || [];
    row.images = reqImgs;
    row.imageFileIds = reqImgs.map(img => img.id);
    if (Number(row.stockedItemCount) > 0) {
      Object.assign(row, queryStockSummary(stockActorsStmt, row.id, ...catArgs));
    } else {
      row.stockActors = [];
      row.lastStockedAt = null;
    }
    if (previewStmt) {
      row.previewItems = previewStmt.all(row.id, ...catArgs).map(p => ({
        ...p,
        hasThumb: Boolean(p.hasThumb),
      }));
      const firstStep = firstStepStmt.get(row.id, ...catArgs);
      row.coverStep = firstStep ? { fileId: firstStep.fileId, hasThumb: Boolean(firstStep.hasThumb), name: firstStep.name } : null;
      const firstItemImg = firstItemImageStmt.get(row.id, ...catArgs);
      row.coverImage = firstItemImg
        ? { id: firstItemImg.id, name: firstItemImg.name, url: `/api/procurement/files/${firstItemImg.id}` }
        : (reqImgs[0] ? { id: reqImgs[0].id, name: reqImgs[0].name, url: reqImgs[0].url } : null);
    }
    attachTrashMetadata(row, user, nowMs);
  }
  return attachLogisticsToRequests(rows, user ? row => logistics.canViewRequestLogistics(user, row) : null);
}

function pendingRequests(user) {
  return enrichRequests(db.prepare('SELECT ' + summaryFields() + ' ' + summaryFrom + pendingWhere + ' ORDER BY r.updated_at,r.id')
    .all(...pendingBindings(user, isChief(user))), true, '', user);
}

function reportFilter(user, params) {
  const {where,bindings} = requestFilter(user,params);
  let reportWhere = where + ` AND r.state<>'draft' AND EXISTS(SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND ${activeLine}${bindings.$category ? ' AND '+categorySql('i')+'=$category' : ''})`;
  if (!isChief(user) && !(user.role === 'admin' && !user.personalOnly)) {
    if (!myRoles(user).some(r=>r.role==='lead')) fail(403,'采购汇总仅向车组组长、采购总负责人和网站管理员开放。');
    reportWhere += " AND EXISTS (SELECT 1 FROM pc_assignments l WHERE l.user_id=$uid AND l.team_id=r.team_id AND l.role='lead')";
  }
  return {where:reportWhere,bindings};
}

function reportRequests(user, params) {
  const {where,bindings} = reportFilter(user,params);
  return enrichRequests(db.prepare('SELECT ' + itemSummaryFields(bindings) + ' ' + summaryFrom + ' WHERE ' + where + ' ORDER BY t.name,r.created_at DESC,r.id').all(bindings), true, bindings.$category || '', user);
}

function reportItems(user, params) {
  const {where,bindings} = reportFilter(user,params);
  return db.prepare(`SELECT r.id AS requestId,r.title,r.notes,r.created_at AS createdAt,r.state,t.name AS teamName,
    COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,i.id AS itemId,i.name,i.spec,i.note,i.quantity,i.unit,
    i.unit_price_cents AS unitPriceCents,i.url,i.material,i.process,i.vendor,${categorySql('i')} AS category,
    sr.actor_name AS receivedBy,sr.created_at AS receivedAt,sr.location AS stockLocation ` + summaryFrom +
    ' JOIN pc_items i ON i.request_id=r.id LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id WHERE ' + where + ' AND ' + activeLine + (bindings.$category ? ' AND ' + categorySql('i') + '=$category' : '') + ' ORDER BY r.created_at DESC,r.id,i.ordinal').all(bindings);
}

async function exportReport(res, user, params) {
  const format = params.get('format');
  if (!Object.hasOwn(reportTypes,format)) fail(400,'请选择 Excel 或 Word 格式。');
  const rows = reportItems(user,params);
  const data = await makeProcurementReport(format,rows);
  res.writeHead(200,{'Content-Type':reportTypes[format],'Content-Disposition':
    "attachment; filename=procurement." + format + "; filename*=UTF-8''" + encodeURIComponent('采购汇总表.' + format),
    'Cache-Control':'private, no-store'});
  res.end(data);
}

function requestFilter(user, params) {
  const conditions = [visible];
  const bindings = scope(user);
  if (params.get('teamId')) {
    conditions.push('r.team_id=$teamId');
    bindings.$teamId = text(params.get('teamId'),'车组',64,true);
  }
  const state = params.get('state');
  if (state) {
    if (!states.includes(state)) fail(400, '未知申请状态。');
    conditions.push('r.state=$state');
    bindings.$state = state;
  }
  if (params.get('mine') === '1') conditions.push('r.applicant_id=$uid');
  const query = text(params.get('q'), '搜索词', 200);
  const parcelVisible = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR EXISTS (SELECT 1 FROM pc_assignments la WHERE la.user_id=$uid AND la.role='lead' AND la.team_id=r.team_id))`;
  if (query) {
    conditions.push(`(instr(lower(r.title),lower($q)) OR instr(lower(r.id),lower($q)) OR instr(lower(t.name),lower($q))
      OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q))
      OR EXISTS (SELECT 1 FROM pc_stock_receipts sr WHERE sr.request_id=r.id AND instr(lower(sr.actor_name),lower($q)))
      OR EXISTS (SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q))))
      OR (${parcelVisible} AND EXISTS (SELECT 1 FROM pc_parcels p WHERE p.request_id=r.id AND (instr(lower(p.tracking_number),lower($q)) OR instr(lower(p.order_reference),lower($q)) OR instr(lower(p.pickup_code),lower($q)) OR instr(lower(p.pickup_station),lower($q))))))`);
    bindings.$q = query;
  }
  for (const [key, operator] of [['from','>='],['to','<='],['date','=']]) {
    const value = params.get(key);
    if (!value) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z')) || new Date(value + 'T00:00:00Z').toISOString().slice(0,10) !== value) fail(400, '日期须为有效的 YYYY-MM-DD。');
    conditions.push("date(r.created_at,'+8 hours')" + operator + '$' + key);
    bindings['$' + key] = value;
  }
  if (params.get('applicant')) { conditions.push('r.applicant_id=$applicant'); bindings.$applicant = integer(Number(params.get('applicant')), '提交人', 1); }
  if (params.get('category')) {
    bindings.$category = knownCategory(params.get('category')) || text(params.get('category'), '采购类别', 100);
    conditions.push(`EXISTS(SELECT 1 FROM pc_items f WHERE f.request_id=r.id AND ${categorySql('f')}=$category)`);
  }
  return {where: conditions.join(' AND '), bindings};
}
function listRequests(user, params) {
  const {where,bindings} = requestFilter(user, params);
  const rows = db.prepare('SELECT ' + summaryFields() + ' ' + summaryFrom + ' WHERE ' + where + ' ORDER BY r.created_at DESC,r.rowid DESC').all(bindings);
  return enrichRequests(rows, true, '', user);
}
function listTrashRequests(user, params) {
  const conditions = [visibleTrashed];
  const bindings = scope(user);
  if (params.get('mine') === '1') conditions.push('r.applicant_id=$uid');
  const trashType = params.get('type') || '';
  if (trashType) {
    if (!['withdraw', 'superseded'].includes(trashType)) fail(400, '未知的回收站分类。');
    conditions.push('r.trash_type=$trashType');
    bindings.$trashType = trashType;
  }
  const query = text(params.get('q'), '搜索词', 200);
  if (query) {
    conditions.push(`(instr(lower(r.title),lower($q)) OR instr(lower(r.id),lower($q)) OR instr(lower(t.name),lower($q))
      OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q))
      OR instr(lower(r.trash_reason),lower($q)) OR instr(lower(r.trashed_by_name),lower($q))
      OR EXISTS (SELECT 1 FROM pc_items i WHERE i.request_id=r.id AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q)))))`);
    bindings.$q = query;
  }
  const rows = db.prepare('SELECT ' + summaryFields() + ' ' + summaryFrom + ' WHERE ' + conditions.join(' AND ') + ' ORDER BY r.trashed_at DESC,r.rowid DESC').all(bindings);
  const enriched = enrichRequests(rows, true, '', user);
  const totalCount = db.prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`).get(scope(user)).count;
  return {requests: enriched, count: totalCount, retentionDays: TRASH_RETENTION_DAYS};
}
function workbench(user, params) {
  const {where,bindings} = requestFilter(user, params);
  const category = categorySql('i');
  const parcelVisible = `(r.applicant_id=$uid OR $pm=1 OR (($chief=1 OR $cainiao=1) AND r.state<>'draft') OR EXISTS (SELECT 1 FROM pc_assignments la WHERE la.user_id=$uid AND la.role='lead' AND la.team_id=r.team_id))`;
  const rowSearch = (bindings.$q ? ` AND (instr(lower(i.name),lower($q)) OR instr(lower(i.spec),lower($q)) OR instr(lower(i.note),lower($q)) OR instr(lower(i.vendor),lower($q)) OR instr(lower(r.title),lower($q)) OR instr(lower(u.username),lower($q)) OR instr(lower(u.display_name),lower($q)) OR instr(lower(COALESCE(sr.actor_name,'')),lower($q)) OR (${parcelVisible} AND EXISTS (SELECT 1 FROM pc_parcels p WHERE p.request_id=r.id AND (instr(lower(p.tracking_number),lower($q)) OR instr(lower(p.order_reference),lower($q)) OR instr(lower(p.pickup_code),lower($q)) OR instr(lower(p.pickup_station),lower($q))))))` : '');
  const itemWhere = where + (params.get('category') ? ' AND ' + category + '=$category' : '') + rowSearch;
  const offset = integer(Number(params.get('offset') || 0), '分页起点', 0);
  const limit = integer(Number(params.get('limit') || 100), '每页数量', 1, 500);
  const from = summaryFrom + ' JOIN pc_items i ON i.request_id=r.id' + quoteJoin + itemReturnJoin + ' LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id LEFT JOIN pc_files mf ON mf.id=i.file_id';
  const requests = listRequests(user, params);
  const reqMap = new Map(requests.map(r => [r.id, r]));
  const chiefName = chiefNamesText();
  const leadsByTeam = new Map();
  const rawItems = db.prepare('SELECT i.id,i.request_id AS requestId,i.ordinal,i.kind,i.discipline,i.vendor,i.name,i.spec,i.note,i.quantity,i.unit,i.unit_price_cents AS unitPriceCents,i.url,i.material,i.process,i.meta,json_array_length(i.threads) AS threadsCount,json_array_length(i.plain_holes) AS plainHolesCount,i.file_id AS fileId,i.drawing_file_id AS drawingFileId,i.archive_file_id AS archiveFileId,mf.dimensions AS fileDimensions,COALESCE(mf.has_thumb,0) AS hasThumb,sr.id AS receiptId,sr.created_at AS receivedAt,sr.actor_name AS receivedBy,sr.location AS stockLocation,(EXISTS(SELECT 1 FROM warehouse_photo_files wpf WHERE wpf.receipt_id=sr.id) OR EXISTS(SELECT 1 FROM warehouse_photos wp WHERE wp.receipt_id=sr.id)) AS hasReceiptPhoto,' + quoteFields + ',' + itemReturnFields + ',' + category + ' AS category,r.title AS requestTitle,r.state,r.team_id AS teamId,r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,\'\'),u.username) AS applicantName,t.name AS teamName,r.created_at AS createdAt ' + from + ' WHERE ' + itemWhere + ' ORDER BY r.created_at DESC,r.rowid DESC,i.ordinal LIMIT $limit OFFSET $offset').all({...bindings,$limit:limit,$offset:offset});
  const itemImagesMap = loadItemImagesMap(rawItems.map(it => it.id));
  const items = rawItems.map(item => {
    const parent = reqMap.get(item.requestId);
    let leads = parent?.leads;
    if (!leads) {
      if (!leadsByTeam.has(item.teamId)) leadsByTeam.set(item.teamId, reviewLeads(item.teamId).map(l => l.name));
      leads = leadsByTeam.get(item.teamId);
    }
    const imgs = itemImagesMap.get(item.id) || [];
    return {
      ...item,
      meta: JSON.parse(item.meta || '{}'),
      images: imgs,
      imageFileIds: imgs.map(img => img.id),
      requestImages: parent?.images || [],
      leads,
      chiefName,
      lastEventAction: parent?.lastEventAction || '',
      lastEventActor: parent?.lastEventActor || '',
      stockedItemCount: parent?.stockedItemCount ?? 0,
      activeItemCount: parent?.activeItemCount ?? 1,
      hasThumb: Boolean(item.hasThumb),
      hasReceiptPhoto: Boolean(item.hasReceiptPhoto),
    };
  });
  attachLogisticsToWorkbenchItems(items, reqMap, row => logistics.canViewRequestLogistics(user, row));
  const total = db.prepare('SELECT COUNT(*) AS n ' + from + ' WHERE ' + itemWhere).get(bindings).n;
  const tree = db.prepare("SELECT date(r.created_at,'+8 hours') AS date,r.applicant_id AS applicantId,COALESCE(NULLIF(u.display_name,''),u.username) AS applicantName,COUNT(*) AS requestCount,SUM((SELECT COUNT(*) FROM pc_items s WHERE s.request_id=r.id)) AS itemCount " + summaryFrom + ' WHERE ' + visible + ' GROUP BY date,r.applicant_id ORDER BY date DESC,applicantName').all(scope(user));
  const facetParams = new URLSearchParams(params);
  facetParams.delete('category');
  const facets = requestFilter(user,facetParams);
  const categories = db.prepare('SELECT ' + category + ' AS name,COUNT(*) AS count ' + from + ' WHERE ' + facets.where + rowSearch + ' GROUP BY 1 ORDER BY 1').all(facets.bindings);
  const trashCount = db.prepare(`SELECT COUNT(*) AS count FROM pc_requests r WHERE ${visibleTrashed}`).get(scope(user)).count;
  return {requests,items,total,offset,limit,tree,categories,trashCount};
}

function requestHeader(user, id, { allowTrashed = false } = {}) {
  const predicate = allowTrashed ? visibleScope : visible;
  const request = db.prepare(`SELECT ${summaryFields()},r.notes,r.order_reference AS orderReference,
    r.tracking_number AS trackingNumber,r.supplier ${summaryFrom} WHERE r.id=$id AND ${predicate}`).get({...scope(user), $id: id});
  if (!request) fail(404, '找不到可访问的采购申请。');
  return request;
}

function detail(user, id, { allowTrashed = false } = {}) {
  const request = requestHeader(user, id, { allowTrashed });
  const reviewers = reviewLeads(request.teamId);
  request.leads = reviewers.map(row => row.name);
  request.reviewerIds = reviewers.map(row => row.id);
  request.chiefName = chiefNamesText();
  request.adminReview = false;
  const rawItems = db.prepare(`SELECT i.id,i.kind,i.discipline,i.vendor,i.name,i.spec,i.note,i.quantity,i.unit,i.unit_price_cents AS unitPriceCents,
    i.url,i.material,i.process,${categorySql('i')} AS category,i.file_id AS fileId,i.drawing_file_id AS drawingFileId,i.archive_file_id AS archiveFileId,
    i.threads,i.plain_holes AS plainHoles,i.meta,
    f.name AS fileName,d.name AS drawingFileName,a.name AS archiveFileName,
    ${quoteFields},${itemReturnFields} FROM pc_items i ${quoteJoin}${itemReturnJoin}
    LEFT JOIN pc_files f ON f.id=i.file_id LEFT JOIN pc_files d ON d.id=i.drawing_file_id LEFT JOIN pc_files a ON a.id=i.archive_file_id
    WHERE i.request_id=? ORDER BY i.ordinal`).all(id);
  const itemImagesMap = loadItemImagesMap(rawItems.map(it => it.id));
  request.items = rawItems.map(item => {
    const imgs = itemImagesMap.get(item.id) || [];
    return {
      ...item,
      threads: JSON.parse(item.threads),
      plainHoles: JSON.parse(item.plainHoles),
      meta: JSON.parse(item.meta || '{}'),
      images: imgs,
      imageFileIds: imgs.map(img => img.id),
    };
  });
  const reqImgs = loadRequestImagesMap([id]).get(id) || [];
  request.images = reqImgs;
  request.imageFileIds = reqImgs.map(img => img.id);
  request.itemReceipts = Object.fromEntries(
    db.prepare(`SELECT sr.item_id AS itemId,sr.id AS receiptId,sr.created_at AS receivedAt,sr.actor_name AS receivedBy,sr.location AS stockLocation,
      (EXISTS(SELECT 1 FROM warehouse_photo_files wpf WHERE wpf.receipt_id=sr.id) OR EXISTS(SELECT 1 FROM warehouse_photos wp WHERE wp.receipt_id=sr.id)) AS hasPhoto
      FROM pc_stock_receipts sr WHERE sr.request_id=?`).all(id).map(r => [r.itemId, { ...r, hasPhoto: Boolean(r.hasPhoto) }])
  );
  if (Number(request.stockedItemCount) > 0) {
    const stockActorsStmt = db.prepare(`SELECT s.actor_name AS name, MAX(s.created_at) AS lastAt
      FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
      WHERE s.request_id=? AND ${activeLine} GROUP BY s.actor_name ORDER BY MIN(s.created_at), MIN(s.rowid)`);
    Object.assign(request, queryStockSummary(stockActorsStmt, id));
  } else {
    request.stockActors = [];
    request.lastStockedAt = null;
  }
  const fileIds = [...new Set(request.items.map(it => it.fileId).filter(Boolean))];
  request.fileMeta = {};
  for (const fid of fileIds) {
    const fRow = db.prepare('SELECT dimensions,has_thumb AS hasThumb FROM pc_files WHERE id=?').get(fid);
    request.fileMeta[fid] = {
      hasThumb: Boolean(fRow?.hasThumb),
      dimensions: fRow?.dimensions || '',
    };
  }
  request.revisionOf = revisionSource(id) || null;
  request.returnedFrom = db.prepare(`SELECT ir.item_id AS itemId,ir.reason,ir.source_state AS sourceState,ir.actor_name AS actorName,
    ir.created_at AS createdAt,ir.request_id AS requestId,p.title AS requestTitle
    FROM pc_item_returns ir JOIN pc_requests p ON p.id=ir.request_id WHERE ir.revision_id=?`).get(id) || null;
  request.revisions = db.prepare(`SELECT h.file_id AS fileId,h.drawing_file_id AS drawingFileId,h.snapshot,h.note,h.created_at AS createdAt
    FROM pc_revision_history h WHERE h.request_id=? ORDER BY h.id`).all(id).map(row=>({...row,snapshot:JSON.parse(row.snapshot)}));
  const canSeeLogistics = logistics.canViewRequestLogistics(user, request);
  if (!canSeeLogistics) {
    request.orderReference = '';
    request.trackingNumber = '';
  }
  const rawEvents = db.prepare(`SELECT id,action,actor_name AS actorName,note,created_at AS createdAt,admin_override AS adminOverride
    FROM pc_events WHERE request_id=? ORDER BY id`).all(id);
  request.events = rawEvents
    .filter(event => canSeeLogistics || !['parcel_add', 'parcel_update', 'parcel_remove'].includes(event.action))
    .map(event => ({...event, adminOverride: Boolean(event.adminOverride)}));
  attachTrashMetadata(request, user);
  return attachLogisticsToDetail(request, canSeeLogistics);
}

export function logEvent(requestId, action, actor, note, adminOverride, at) {
  db.prepare(`INSERT INTO pc_events(request_id,action,actor_id,actor_name,note,admin_override,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(requestId, action, actor.id, actor.name || actor.username, note, Number(adminOverride), at);
}
function purchaseUrl(value) {
  const link = text(value, '购买链接', 4096);
  if (!link) return '';
  let parsed;
  try { parsed = new URL(link); } catch { fail(400, '购买链接格式无效。'); }
  if (!/^https?:\/\//i.test(link) || !parsed.hostname || parsed.username || parsed.password || /[\x00-\x1f\\]/.test(link)) {
    fail(400, '请输入 HTTP 或 HTTPS 购买链接。');
  }
  return link;
}

function holePosition(value) {
  object(value, '孔位标注');
  const meshIndex = integer(value.meshIndex, '网格编号', 0);
  const faceIndex = integer(value.faceIndex, '面编号', 0);
  const point = value.point;
  if (!Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite)) fail(400, '孔位标注须包含三个有效坐标。');
  return {meshIndex, faceIndex, point};
}

function plainHoleAnnotations(values = [], threads) {
  if (!Array.isArray(values) || values.length + threads.length > 200) fail(400, '每个零件最多可保存 200 处孔位标注。');
  const key = face => `${face.meshIndex}/${face.faceIndex}`;
  const occupied = new Set(threads.map(key));
  return values.map(value => {
    const face = holePosition(value);
    if (occupied.has(key(face))) fail(400, '同一孔面只能保存一种加工要求。');
    occupied.add(key(face));
    return face;
  });
}

function threadAnnotations(values = []) {
  if (!Array.isArray(values) || values.length > 200) fail(400, '每个零件最多可标注 200 个螺纹孔。');
  return values.map(value => {
    const face = holePosition(value);
    const thread = text(value.thread, '螺纹规格', 64, true);
    if (value.depthMode !== undefined) {
      if (value.depthMode !== 'supplier' || value.through != null || value.depthMm != null) {
        fail(400, '供应商识别深度的攻丝要求只能指定螺纹规格。');
      }
      return {...face, thread, depthMode:'supplier'};
    }
    const {through} = value;
    if (typeof through !== 'boolean') fail(400, '请选择是否为通孔。');
    const depthMm = value.depthMm ?? null;
    if (!(through && depthMm === null) && (!Number.isFinite(depthMm) || depthMm < 0 || (!through && depthMm === 0))) {
      fail(400, '请填写有效的螺纹深度（毫米）。');
    }
    return {...face, thread, depthMm, through};
  });
}

function cleanMeta(value) {
  if (value == null || value === '') return {};
  object(value, '专业参数');
  const out = {};
  const entries = Object.entries(value);
  if (entries.length > 32) fail(400, '专业参数字段过多。');
  for (const [k, v] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k)) fail(400, '专业参数键名无效。');
    if (v == null || v === '') continue;
    if (typeof v === 'boolean') out[k] = v;
    else out[k] = text(String(v), '专业参数', 300);
  }
  return out;
}

function retainedRequestFiles(requestId) {
  const ids = new Set();
  if (!requestId) return ids;
  for (const row of db.prepare('SELECT file_id,drawing_file_id,archive_file_id FROM pc_items WHERE request_id=?').all(requestId)) {
    if (row.file_id) ids.add(row.file_id);
    if (row.drawing_file_id) ids.add(row.drawing_file_id);
    if (row.archive_file_id) ids.add(row.archive_file_id);
  }
  for (const row of db.prepare('SELECT im.file_id FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id WHERE i.request_id=?').all(requestId)) {
    ids.add(row.file_id);
  }
  for (const row of db.prepare('SELECT file_id FROM pc_request_images WHERE request_id=?').all(requestId)) {
    ids.add(row.file_id);
  }
  return ids;
}

function attachment(value, actor, applicantId, retained, extensions, required, excludeDraftId = '') {
  const id = text(value, '附件 ID', 64, required);
  if (!id) return null;
  const file = db.prepare('SELECT owner_id,name,mime_type AS mimeType FROM pc_files WHERE id=?').get(id);
  if (!file || (file.owner_id !== actor.id && (actor.role !== 'admin' || actor.personalOnly) && !retained.has(id))) fail(404, '找不到可用于本申请的附件。');
  const isImageSlot = extensions === imageExtensions;
  if (isImageSlot) {
    if (!imageMimes.has(file.mimeType) || !imageExtensions.includes(extname(file.name).toLowerCase())) {
      fail(400, '参考图片仅支持已校验的 PNG、JPG、WebP 或 GIF 图片附件。');
    }
  } else {
    if (file.mimeType || !extensions.includes(extname(file.name).toLowerCase())) {
      fail(400, '请将 STEP 模型、DWG 图纸和 Gerber 压缩包放入对应的附件栏。');
    }
  }
  const otherDraft = db.prepare(`SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id
    WHERE (i.file_id=? OR i.drawing_file_id=? OR i.archive_file_id=?) AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`).get(id, id, id, excludeDraftId, applicantId) ||
    db.prepare(`SELECT 1 FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id JOIN pc_requests r ON r.id=i.request_id
      WHERE im.file_id=? AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`).get(id, excludeDraftId, applicantId) ||
    db.prepare(`SELECT 1 FROM pc_request_images ri JOIN pc_requests r ON r.id=ri.request_id
      WHERE ri.file_id=? AND r.id<>? AND r.trashed_at IS NULL AND r.applicant_id<>? AND r.state IN ('draft','rejected') LIMIT 1`).get(id, excludeDraftId, applicantId);
  if (otherDraft) fail(409, '此附件已用于其他申请人的草稿。');
  return id;
}

function imageAttachments(values, actor, applicantId, retained, maxCount, label, excludeDraftId = '') {
  if (values == null) return [];
  if (!Array.isArray(values)) fail(400, `${label}须为数组。`);
  if (values.length > maxCount * 5) fail(400, `${label}最多上传 ${maxCount} 张。`);
  const uniqueRaw = [];
  const seen = new Set();
  for (const raw of values) {
    const id = text(raw, '附件 ID', 64, true);
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueRaw.push(id);
    if (uniqueRaw.length > maxCount) fail(400, `${label}最多上传 ${maxCount} 张。`);
  }
  return uniqueRaw.map(id => attachment(id, actor, applicantId, retained, imageExtensions, true, excludeDraftId));
}

function replaceRequestImages(requestId, values, actor, applicantId, retained, excludeDraftId = '') {
  const imageIds = imageAttachments(values, actor, applicantId, retained, maxImagesPerRequest, '采购单附图', excludeDraftId);
  db.prepare('DELETE FROM pc_request_images WHERE request_id=?').run(requestId);
  const insert = db.prepare('INSERT INTO pc_request_images(request_id,file_id,ordinal) VALUES(?,?,?)');
  imageIds.forEach((fid, idx) => insert.run(requestId, fid, idx));
}

function replaceItems(requestId, values, actor, applicantId, extraRetained = null, excludeDraftId = '') {
  const returnedRows = db.prepare(`SELECT i.id, i.ordinal FROM pc_items i
    WHERE i.request_id=? AND (EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') OR EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id))
    ORDER BY i.ordinal`).all(requestId);
  const returnedIds = new Set(returnedRows.map(row => row.id));
  const activeValues = Array.isArray(values) ? values.filter(v => !v?.id || !returnedIds.has(v.id)) : values;
  if (!Array.isArray(activeValues) || !activeValues.length) fail(400, '请至少提供一个采购明细。');
  if (activeValues.length + returnedRows.length > importItemLimit) fail(400, '每张申请最多 1000 个明细，请分批提交。');
  const previousIds = new Set(db.prepare('SELECT id FROM pc_items WHERE request_id=?').all(requestId).map(row => row.id));
  const prevItemImages = loadItemImagesMap([...previousIds]);
  const claimed = new Set(returnedIds);
  const retained = retainedRequestFiles(requestId);
  if (extraRetained) for (const fid of extraRetained) retained.add(fid);
  const insert = db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,
    url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertItemImage = db.prepare('INSERT INTO pc_item_images(item_id,file_id,ordinal) VALUES(?,?,?)');
  db.prepare("DELETE FROM pc_items WHERE request_id=? AND id NOT IN (SELECT item_id FROM pc_quote_lines WHERE state='returned' UNION SELECT item_id FROM pc_item_returns)").run(requestId);
  const ordinalOffset = returnedRows.length ? Math.max(...returnedRows.map(r => r.ordinal)) + 1 : 0;
  let total = 0;
  for (const [index, input] of activeValues.entries()) {
    object(input, '采购明细');
    const kind = input.kind ?? 'standard';
    if (!['standard', 'machining'].includes(kind)) fail(400, '未知的采购明细类型。');
    const discipline = text(input.discipline, '采购专业', 32);
    if (discipline && !disciplineIds.includes(discipline)) fail(400, '未知的采购专业。');
    const vendor = text(input.vendor, '厂商或渠道', 200);
    const meta = cleanMeta(input.meta);
    const name = text(input.name, '品名', 200, true);
    // Machining specs can also carry a surface treatment and a note for each annotated face.
    const spec = text(input.spec, '规格', kind === 'machining' ? 48 * 1024 : 2000);
    const itemNote = text(input.note, '单件备注', 1000);
    const quantity = integer(input.quantity, '数量', 1, maxQuantity);
    const unit = text(input.unit, '单位', 32) || '件';
    const price = integer(input.unitPriceCents ?? 0, '单价（分）', 0);
    total += price * quantity;
    if (!Number.isSafeInteger(total)) fail(400, '采购金额超出精确计价范围。');
    const url = purchaseUrl(input.url);
    const material = text(input.material, '材料', 200);
    const process = text(input.process, '工艺', 500);
    if (input.category != null && !knownCategory(input.category)) fail(400, '未知的采购类别。');
    const category = itemCategory({kind,process,category:input.category});
    const model = attachment(input.fileId, actor, applicantId, retained, ['.step', '.stp'], false, excludeDraftId);
    const drawing = attachment(input.drawingFileId, actor, applicantId, retained, ['.dwg'], false, excludeDraftId);
    const archiveFile = attachment(input.archiveFileId, actor, applicantId, retained, ['.zip'], false, excludeDraftId);
    const itemId = previousIds.has(input.id) ? input.id : randomUUID();
    const rawItemImageIds = Object.hasOwn(input, 'imageFileIds')
      ? input.imageFileIds
      : (previousIds.has(input.id) ? (prevItemImages.get(input.id) || []).map(img => img.id) : []);
    const itemImageIds = imageAttachments(rawItemImageIds, actor, applicantId, retained, maxImagesPerItem, '物料参考图片', excludeDraftId);
    if (kind === 'machining' && !model && !drawing) fail(400, '加工件至少需要 STEP 模型或 DWG 图纸。');
    const threads = threadAnnotations(input.threads);
    const plainHoles = plainHoleAnnotations(input.plainHoles, threads);
    if ((threads.length || plainHoles.length) && (kind !== 'machining' || !model)) fail(400, '请在加工件的 STEP 模型上标注孔位。');
    if (claimed.has(itemId)) fail(400,'申请内的明细编号重复。');
    claimed.add(itemId);
    insert.run(itemId, requestId, ordinalOffset + index, kind, name, spec, quantity, unit, price,
      url, material, process, model, drawing, JSON.stringify(threads), category, JSON.stringify(plainHoles),
      discipline, vendor, archiveFile, JSON.stringify(meta), itemNote);
    itemImageIds.forEach((fid, imgIdx) => insertItemImage.run(itemId, fid, imgIdx));
  }
}

function moveRequestToTrashTx(user, request, { trashType = 'withdraw', reason = '', supersededById = null, at = now() } = {}) {
  const actorName = user.name || user.username;
  db.prepare(`UPDATE pc_requests
    SET trashed_at=?, trashed_by=?, trashed_by_name=?, trash_type=?, trash_reason=?, superseded_by_id=?, updated_at=?
    WHERE id=?`).run(at, user.id, actorName, trashType, reason, supersededById, at, request.id);
  const override = request.applicantId !== user.id;
  const action = trashType === 'superseded' ? 'superseded' : 'trash';
  const note = reason || (trashType === 'superseded' ? '已被新采购单顶掉并移入回收站' : '撤销采购单并移入回收站');
  logEvent(request.id, action, user, note, override, at);
  reconcileSyncedPackages();
}

function createRequest(user, input) {
  const teamId = applicantTeam(user,text(input.teamId,'所属组',64));
  const title = text(input.title, '标题', 200, true);
  const notes = text(input.notes, '申请说明', 4000);
  const supersedesId = text(input.supersedesRequestId, '待顶掉的原采购单', 64);
  const supersedesUpdatedAt = text(input.supersedesUpdatedAt, '原采购单版本', 64);
  let targetOld = null;
  let extraRetained = null;
  if (supersedesId) {
    targetOld = requestHeader(user, supersedesId);
    const check = checkTrashable(user, targetOld);
    if (!check.ok) fail(check.status, check.message);
    if (teamId !== targetOld.teamId) {
      fail(400, '顶掉原采购单时不能更改所属组；如需跨组采购，请先撤销原单后重新发起。');
    }
    if (supersedesUpdatedAt && targetOld.updatedAt !== supersedesUpdatedAt) {
      fail(409, '原采购单在你编辑期间已发生变化，请刷新查看最新内容后再重新提交。');
    }
    extraRetained = retainedRequestFiles(targetOld.id);
  }
  const excludeDraftId = targetOld?.id || '';
  const id = randomUUID(), at = now();
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,created_at,updated_at)
    VALUES(?,?,?,?,?,'draft',?,?)`).run(id, title, teamId, user.id, notes, at, at);
  replaceItems(id, input.items, user, user.id, extraRetained, excludeDraftId);
  if (input.imageFileIds !== undefined) {
    replaceRequestImages(id, input.imageFileIds, user, user.id, extraRetained || new Set(), excludeDraftId);
  }
  logEvent(id, 'create', user, targetOld ? '修改重提并顶掉原采购单' : '', false, at);
  if (input.submitImmediately === true) {
    act(user, id, { action: 'submit', teamId });
  }
  if (targetOld) {
    moveRequestToTrashTx(user, targetOld, {
      trashType: 'superseded',
      reason: '已被新采购单顶掉',
      supersededById: id,
      at,
    });
  }
  return {request: detail(user, id)};
}

function editRequest(user, id, input) {
  const request = requestHeader(user, id);
  if (request.applicantId !== user.id && (user.role !== 'admin' || user.personalOnly) && !leadsTeam(user.id,request.teamId))
    fail(403, '只有申请人、本组组长和网站管理员可以编辑申请。');
  if (!['draft', 'rejected'].includes(request.state)) fail(409, '只有草稿或退回的申请可以编辑。');
  if (!['title', 'notes', 'items', 'teamId', 'imageFileIds'].some(key => Object.hasOwn(input, key))) fail(400, '请提供要修改的标题、说明、附图或明细。');
  const title = input.title === undefined ? request.title : text(input.title, '标题', 200, true);
  const notes = input.notes === undefined ? request.notes : text(input.notes, '申请说明', 4000);
  let teamId = request.teamId;
  if (input.teamId !== undefined && input.teamId !== teamId) {
    if (request.applicantId !== user.id && !user.superAdmin && !(user.role === 'admin' && !user.personalOnly)) {
      fail(403,'只有申请人和管理员可以修改申请归属。');
    }
    teamId = applicantTeam(user,text(input.teamId,'所属组',64));
  }
  const retainedBefore = retainedRequestFiles(id);
  if (input.items !== undefined && revisionSource(id) && (!Array.isArray(input.items) || input.items.length!==1 || input.items[0]?.kind!=='machining' || !input.items[0].fileId)) fail(400,'修订单仅包含被退回的一个 STEP 零件。');
  if (input.items !== undefined) replaceItems(id, input.items, user, request.applicantId, retainedBefore);
  if (input.imageFileIds !== undefined) replaceRequestImages(id, input.imageFileIds, user, request.applicantId, retainedBefore);
  const at = now();
  db.prepare('UPDATE pc_requests SET title=?,notes=?,team_id=?,updated_at=? WHERE id=?').run(title, notes, teamId, at, id);
  logEvent(id, 'edit', user, '', request.applicantId !== user.id, at);
  return {request: detail(user, id)};
}

function trashRequest(user, id, input = {}) {
  const request = requestHeader(user, id, { allowTrashed: true });
  const check = checkTrashable(user, request);
  if (!check.ok) fail(check.status, check.message);
  const reason = text(input?.reason, '撤销原因', 500);
  const at = now();
  moveRequestToTrashTx(user, request, { trashType: 'withdraw', reason, supersededById: null, at });
  return {request: detail(user, id, { allowTrashed: true })};
}

function restoreRequest(user, id, input = {}) {
  const request = requestHeader(user, id, { allowTrashed: true });
  if (!request.trashedAt) fail(409, '该采购单不在回收站中。');
  if (!canManageTrashedRequest(user, request)) fail(403, '当前账号无权恢复该采购单。');
  const trashedMs = Date.parse(request.trashedAt);
  if (Number.isFinite(trashedMs) && Date.now() >= trashedMs + trashRetentionMs) {
    fail(410, '该回收站采购单已超过 30 天保留期，无法恢复。');
  }
  const activeCount = db.prepare(`SELECT COUNT(*) AS n FROM pc_items i WHERE i.request_id=? AND ${activeLine}`).get(id).n;
  if (activeCount === 0) {
    fail(409, '该采购单所有明细均已退回并生成修订采购单，无有效物料可恢复，请直接处理对应的修订采购单。');
  }
  const note = text(input?.note, '恢复说明', 500);
  const at = now();
  const activeReplacement = request.trashType === 'superseded' && request.supersededById
    ? db.prepare('SELECT id FROM pc_requests WHERE id=? AND trashed_at IS NULL').get(request.supersededById)
    : null;
  const restoredAsDraft = Boolean(activeReplacement && request.state !== 'draft');
  if (restoredAsDraft) {
    db.prepare(`UPDATE pc_requests
      SET state='draft', order_reference='', tracking_number='', supplier='',
          trashed_at=NULL, trashed_by=NULL, trashed_by_name='', trash_type='', trash_reason='', superseded_by_id=NULL, updated_at=?
      WHERE id=?`).run(at, id);
  } else {
    db.prepare(`UPDATE pc_requests
      SET trashed_at=NULL, trashed_by=NULL, trashed_by_name='', trash_type='', trash_reason='', superseded_by_id=NULL, updated_at=?
      WHERE id=?`).run(at, id);
  }
  const eventNote = restoredAsDraft
    ? (note ? `${note} · 因替代新单仍在进行中，已恢复为草稿以便核对` : '从回收站恢复为草稿（替代新单仍在进行中，避免重复审批）')
    : (note || '从回收站恢复采购单');
  logEvent(id, 'restore', user, eventNote, request.applicantId !== user.id, at);
  reconcileSyncedPackages();
  return {request: detail(user, id), restoredAsDraft};
}

const fileReferencedSql = `SELECT 1 WHERE
  EXISTS (SELECT 1 FROM pc_items WHERE file_id=$id OR drawing_file_id=$id OR archive_file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_item_images WHERE file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_request_images WHERE file_id=$id)
  OR EXISTS (SELECT 1 FROM pc_revision_history WHERE file_id=$id OR drawing_file_id=$id)`;

function hasLivingRevisionChildren(requestId) {
  return Boolean(db.prepare(`SELECT 1 FROM pc_quote_lines l
    JOIN pc_items i ON i.id=l.item_id
    JOIN pc_requests child ON child.id=l.revision_id
    WHERE i.request_id=? AND l.revision_id IS NOT NULL AND child.trashed_at IS NULL LIMIT 1`).get(requestId)) ||
    Boolean(db.prepare(`SELECT 1 FROM pc_item_returns ir
      JOIN pc_requests child ON child.id=ir.revision_id
      WHERE ir.request_id=? AND ir.revision_id IS NOT NULL AND child.trashed_at IS NULL LIMIT 1`).get(requestId));
}

function permanentlyDeleteTrashedRequestTx(requestId) {
  const row = db.prepare('SELECT id, trashed_at AS trashedAt FROM pc_requests WHERE id=?').get(requestId);
  if (!row || !row.trashedAt) return [];
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(requestId)) {
    fail(409, '该采购单已有入库记录，无法彻底删除。');
  }
  if (hasLivingRevisionChildren(requestId)) {
    fail(409, '该采购单关联的修订采购单仍在有效流程中，请先处理或清理对应修订单后再彻底删除原单。');
  }
  const candidateFiles = new Set();
  for (const r of db.prepare('SELECT file_id,drawing_file_id,archive_file_id FROM pc_items WHERE request_id=?').all(requestId)) {
    if (r.file_id) candidateFiles.add(r.file_id);
    if (r.drawing_file_id) candidateFiles.add(r.drawing_file_id);
    if (r.archive_file_id) candidateFiles.add(r.archive_file_id);
  }
  for (const r of db.prepare('SELECT im.file_id FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id WHERE i.request_id=?').all(requestId)) {
    candidateFiles.add(r.file_id);
  }
  for (const r of db.prepare('SELECT file_id FROM pc_request_images WHERE request_id=?').all(requestId)) {
    candidateFiles.add(r.file_id);
  }
  for (const r of db.prepare('SELECT file_id,drawing_file_id FROM pc_revision_history WHERE request_id=?').all(requestId)) {
    if (r.file_id) candidateFiles.add(r.file_id);
    if (r.drawing_file_id) candidateFiles.add(r.drawing_file_id);
  }
  const affectedBatches = db.prepare(`SELECT DISTINCT batch_id FROM pc_quote_lines
    WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)`).all(requestId).map(r => r.batch_id);
  db.prepare('UPDATE pc_quote_lines SET revision_id=NULL WHERE revision_id=?').run(requestId);
  db.prepare('UPDATE pc_item_returns SET revision_id=NULL WHERE revision_id=?').run(requestId);
  db.prepare('UPDATE pc_requests SET superseded_by_id=NULL WHERE superseded_by_id=?').run(requestId);
  db.prepare('DELETE FROM pc_item_returns WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_quote_lines WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)').run(requestId);
  for (const batchId of affectedBatches) {
    if (!db.prepare('SELECT 1 FROM pc_quote_lines WHERE batch_id=? LIMIT 1').get(batchId)) {
      db.prepare('DELETE FROM pc_quotes WHERE id=?').run(batchId);
    }
  }
  db.prepare('DELETE FROM pc_revision_history WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_events WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_parcels WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_request_images WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_item_images WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?)').run(requestId);
  db.prepare('DELETE FROM pc_items WHERE request_id=?').run(requestId);
  db.prepare('DELETE FROM pc_requests WHERE id=?').run(requestId);

  const orphanIds = [];
  const stillReferenced = db.prepare(fileReferencedSql);
  const deleteFileRow = db.prepare('DELETE FROM pc_files WHERE id=?');
  const queueDelete = db.prepare('INSERT OR IGNORE INTO pc_pending_file_deletes(file_id,created_at) VALUES(?,?)');
  const at = now();
  for (const fid of candidateFiles) {
    if (!stillReferenced.get({$id: fid})) {
      deleteFileRow.run(fid);
      queueDelete.run(fid, at);
      orphanIds.push(fid);
    }
  }
  reconcileSyncedPackages();
  return orphanIds;
}

async function unlinkIfExists(targetPath) {
  try {
    await unlink(targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    return false;
  }
}

async function flushPendingFileDeletes(extraIds = []) {
  const rows = db.prepare('SELECT file_id AS id FROM pc_pending_file_deletes').all();
  const ids = [...new Set([...rows.map(r => r.id), ...extraIds].filter(Boolean))];
  if (!ids.length) return 0;
  let cleaned = 0;
  const clearPending = db.prepare('DELETE FROM pc_pending_file_deletes WHERE file_id=?');
  for (const fid of ids) {
    const [mainOk, thumbOk] = await Promise.all([
      unlinkIfExists(join(fileDirectory, fid)),
      unlinkIfExists(join(thumbDirectory, `${fid}.png`)),
    ]);
    if (mainOk && thumbOk) {
      clearPending.run(fid);
      cleaned++;
    }
  }
  return cleaned;
}

async function deleteTrashedRequest(user, id) {
  const orphanIds = transaction(() => {
    const request = requestHeader(user, id, { allowTrashed: true });
    if (!request.trashedAt) fail(409, '请先将采购单撤销移入回收站，再执行彻底删除。');
    if (!canManageTrashedRequest(user, request)) fail(403, '当前账号无权删除该回收站采购单。');
    return permanentlyDeleteTrashedRequestTx(id);
  });
  await flushPendingFileDeletes(orphanIds);
  return {deleted: true, id};
}

const unreferencedFileGraceMs = 24 * 60 * 60 * 1000;

export async function purgeExpiredTrashedRequests(nowMs = Date.now()) {
  const cutoff = new Date(nowMs - trashRetentionMs).toISOString();
  const unreferencedCutoff = new Date(nowMs - unreferencedFileGraceMs).toISOString();
  const {purgedCount, orphanIds} = transaction(() => {
    const expiredRows = db.prepare(`SELECT id FROM pc_requests r
      WHERE r.trashed_at IS NOT NULL AND r.trashed_at<=?
        AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.request_id=r.id)
        AND NOT EXISTS (SELECT 1 FROM pc_quote_lines l JOIN pc_items i ON i.id=l.item_id
          JOIN pc_requests child ON child.id=l.revision_id
          WHERE i.request_id=r.id AND l.revision_id IS NOT NULL AND child.trashed_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM pc_item_returns ir JOIN pc_requests child ON child.id=ir.revision_id
          WHERE ir.request_id=r.id AND ir.revision_id IS NOT NULL AND child.trashed_at IS NULL)
      ORDER BY r.trashed_at ASC`).all(cutoff);
    const collected = [];
    for (const row of expiredRows) {
      collected.push(...permanentlyDeleteTrashedRequestTx(row.id));
    }
    const staleFiles = db.prepare(`SELECT f.id FROM pc_files f
      WHERE f.created_at<=?
        AND NOT EXISTS (SELECT 1 FROM pc_items i WHERE i.file_id=f.id OR i.drawing_file_id=f.id OR i.archive_file_id=f.id)
        AND NOT EXISTS (SELECT 1 FROM pc_item_images im WHERE im.file_id=f.id)
        AND NOT EXISTS (SELECT 1 FROM pc_request_images ri WHERE ri.file_id=f.id)
        AND NOT EXISTS (SELECT 1 FROM pc_revision_history h WHERE h.file_id=f.id OR h.drawing_file_id=f.id)
      LIMIT 500`).all(unreferencedCutoff);
    if (staleFiles.length) {
      const deleteFileRow = db.prepare('DELETE FROM pc_files WHERE id=?');
      const queueDelete = db.prepare('INSERT OR IGNORE INTO pc_pending_file_deletes(file_id,created_at) VALUES(?,?)');
      const at = now();
      for (const f of staleFiles) {
        deleteFileRow.run(f.id);
        queueDelete.run(f.id, at);
        collected.push(f.id);
      }
    }
    return {purgedCount: expiredRows.length, orphanIds: collected};
  });
  await flushPendingFileDeletes(orphanIds);
  return {purgedCount, orphanFileCount: orphanIds.length};
}

export function startProcurementTrashCleanup() {
  purgeExpiredTrashedRequests().catch(error => console.error('procurement trash cleanup:', error.message));
  const timer = setInterval(() => {
    purgeExpiredTrashedRequests().catch(error => console.error('procurement trash cleanup:', error.message));
  }, trashCleanupIntervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

const transitions = {
  submit:  {from: ['draft', 'rejected'], to: 'submitted', by: 'applicant'},
  approve: {from: ['submitted'], to: 'approved', by: 'lead'},
  reject:  {from: ['submitted'], to: 'rejected', by: 'lead'},
  order:   {from: ['approved'], to: 'ordered', by: 'buyer'},
  chiefApprove: {from: ['approved'], to: 'ordered', by: 'buyer'},
  chiefReject:  {from: ['approved'], to: 'rejected', by: 'buyer'},
  orderReject:  {from: ['ordered'], to: 'rejected', by: 'orderReturner'},
  receive: {from: ['ordered'], to: 'received', by: 'applicant'}
};

function responsible(user, request, role) {
  if (role === 'applicant') return request.applicantId === user.id;
  if (role === 'buyer') return isChief(user);
  if (role === 'lead') return leadsTeam(user.id,request.teamId);
  if (role === 'orderReturner') return isChief(user) || leadsTeam(user.id,request.teamId) || (user.role === 'admin' && !user.personalOnly);
  return myRoles(user).some(a => a.role === role);
}

function returnItem(user, id, input) {
  const parent = requestHeader(user, id);
  if (!['submitted', 'approved', 'ordered'].includes(parent.state)) {
    fail(409, '只有待组长审批、待采购审批或未下单状态的申请可以单独退回货品。');
  }
  const projectAdmin = user.role === 'admin' && !user.personalOnly;
  let override = false;
  if (parent.state === 'submitted') {
    const isLead = leadsTeam(user.id, parent.teamId);
    override = !isLead;
    if (override && parent.applicantId === user.id) fail(403, '只有本组正式任命的组长可以审核本人的申请。');
    if (override && !user.superAdmin) fail(403, '当前账号无权在此阶段单独退回此货品。');
  } else if (parent.state === 'approved') {
    const chief = isChief(user);
    override = !chief;
    if (override && !user.superAdmin) fail(403, '当前账号无权在此阶段单独退回此货品。');
  } else if (parent.state === 'ordered') {
    const isLead = leadsTeam(user.id, parent.teamId);
    const chief = isChief(user);
    if (!chief && !isLead && !projectAdmin && !user.superAdmin) fail(403, '当前账号无权在此阶段单独退回此货品。');
    override = !chief && !isLead;
    if (db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(id) || parent.orderReference || parent.trackingNumber) {
      fail(409, '仅「未下单」状态的采购单可单独退回货品；若厂家取消订单，请先移除关联包裹后再退回。');
    }
  }
  const itemId = text(input.itemId, '货品 ID', 64, true);
  const reason = text(input.reason ?? input.note, '单件退回原因', 2000, true);
  const item = db.prepare(`SELECT i.*,
    EXISTS(SELECT 1 FROM pc_quote_lines q WHERE q.item_id=i.id AND q.state='returned') AS quoteReturned,
    EXISTS(SELECT 1 FROM pc_item_returns r WHERE r.item_id=i.id) AS itemReturned
    FROM pc_items i WHERE i.id=? AND i.request_id=?`).get(itemId, id);
  if (!item) fail(404, '找不到这张申请中的货品。');
  if (item.quoteReturned || item.itemReturned) fail(409, '这个货品已经单独退回。');
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE item_id=? LIMIT 1').get(item.id)) {
    fail(409, '这个货品已经拍照入库，无法退回。');
  }
  if (db.prepare("SELECT 1 FROM pc_quote_lines WHERE item_id=? AND state IN ('pending','issue') LIMIT 1").get(item.id)) {
    fail(409, '这个货品正在铨洲报价核对中，请先在报价批次中处理或撤销送报。');
  }
  const revisionId = randomUUID(), revisionItemId = randomUUID(), at = now();
  const title = ('修订 · ' + item.name).slice(0, 200);
  db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,created_at,updated_at)
    VALUES(?,?,?,?,?,'rejected',?,?)`).run(revisionId, title, parent.teamId, parent.applicantId, '', at, at);
  db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note)
    SELECT ?,?,0,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note FROM pc_items WHERE id=?`).run(revisionItemId, revisionId, item.id);
  db.prepare('INSERT INTO pc_item_images(item_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_item_images WHERE item_id=? ORDER BY ordinal').run(revisionItemId, item.id);
  db.prepare(`INSERT INTO pc_item_returns(item_id,request_id,revision_id,reason,source_state,actor_id,actor_name,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(item.id, id, revisionId, reason, parent.state, user.id, user.name || user.username, at);
  db.prepare('UPDATE pc_requests SET updated_at=? WHERE id=?').run(at, id);
  logEvent(id, 'item_return', user, `${item.name} · ${reason}`, override, at);
  logEvent(revisionId, 'item_return', user, reason, override, at);
  const hasRemaining = db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id);
  const hasReceipts = db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id);
  let parentSuperseded = false;
  if (!hasRemaining && !hasReceipts) {
    db.prepare('INSERT OR IGNORE INTO pc_request_images(request_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_request_images WHERE request_id=? ORDER BY ordinal').run(revisionId, id);
    db.prepare(`UPDATE pc_requests
      SET trashed_at=?, trashed_by=?, trashed_by_name=?, trash_type='superseded', trash_reason='全部货品已单独退回并生成修订单替代', superseded_by_id=?, updated_at=?
      WHERE id=? AND trashed_at IS NULL`).run(at, user.id, user.name || user.username, revisionId, at, id);
    logEvent(id, 'superseded', user, '全部货品已单独退回并由修订单替代，自动移入回收站', parent.applicantId !== user.id, at);
    parentSuperseded = true;
    reconcileSyncedPackages();
  } else if (parent.state === 'ordered' && hasReceipts) {
    const remainingUnstocked = db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine}
      AND NOT EXISTS (SELECT 1 FROM pc_stock_receipts s WHERE s.item_id=i.id) LIMIT 1`).get(id);
    if (!remainingUnstocked) {
      db.prepare("UPDATE pc_requests SET state='stocked',updated_at=? WHERE id=?").run(at, id);
      logEvent(id, 'stock', user, '其余有效物料均已入库，本单自动完成入库', false, at);
    }
    reconcileSyncedPackages();
  }
  return {
    request: detail(user, id, { allowTrashed: true }),
    itemReturn: { itemId: item.id, revisionId, reason, sourceState: parent.state, parentSuperseded },
  };
}

function withdrawRequest(user, id, input) {
  const request = requestHeader(user, id);
  const isOwner = request.applicantId === user.id;
  if (!isOwner && !user.superAdmin) {
    fail(403, '只有申请人本人可以主动撤回自己的采购申请。');
  }
  if (['draft', 'rejected'].includes(request.state)) {
    fail(409, '当前申请已处于可编辑状态，请直接点击「编辑申请」。');
  }
  if (!['submitted', 'approved'].includes(request.state)) {
    fail(409, '采购已确认购买，无法主动撤回；如需调整请联系采购负责人或本组组长。');
  }
  if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id)) {
    fail(409, '该申请已有物料入库，无法撤回。');
  }
  if (!db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id)) {
    fail(409, '该采购单的有效货品均已单独退回，请直接处理对应的修订单。');
  }
  if (db.prepare("SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? AND q.state IN ('pending','issue') LIMIT 1").get(id)) {
    fail(409, '该采购单有零件正在铨洲报价核对中，请先联系采购撤销报价后再撤回。');
  }
  const note = text(input.note ?? input.reason, '撤回说明', 2000);
  const at = now();
  const affectedBatches = db.prepare(`SELECT DISTINCT batch_id FROM pc_quote_lines
    WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`).all(id).map(r => r.batch_id);
  db.prepare(`DELETE FROM pc_quote_lines
    WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`).run(id);
  for (const batchId of affectedBatches) {
    if (!db.prepare('SELECT 1 FROM pc_quote_lines WHERE batch_id=? LIMIT 1').get(batchId)) {
      db.prepare('DELETE FROM pc_quotes WHERE id=?').run(batchId);
    }
  }
  const priorLabel = request.state === 'approved' ? '待采购审批' : '待组长审批';
  const eventNote = note || `在「${priorLabel}」阶段主动撤回为草稿，准备重新修改`;
  db.prepare("UPDATE pc_requests SET state='draft',updated_at=? WHERE id=?").run(at, id);
  reconcileSyncedPackages();
  logEvent(id, 'withdraw', user, eventNote, !isOwner, at);
  return {request: detail(user, id)};
}

function act(user, id, input) {
  const request = requestHeader(user, id);
  const action = input.action;
  if (action === 'returnItem') return returnItem(user, id, input);
  if (action === 'withdraw') return withdrawRequest(user, id, input);
  if (action === 'stock') fail(409,'请在入库管理中选择物料并提交验收照片。');
  if (typeof action !== 'string' || !Object.hasOwn(transitions, action)) fail(400, '未知采购操作。');
  const {from, to, by} = transitions[action];
  const override = !responsible(user, request, by);
  if (override && by === 'lead' && request.applicantId === user.id) fail(403,'只有本组正式任命的组长可以审核本人的申请。');
  if (override && !user.superAdmin) {
    const teamDelegate = by === 'applicant' && leadsTeam(user.id,request.teamId);
    const legacyReceipt = action === 'receive' && user.role === 'admin' && !user.personalOnly;
    if (!teamDelegate && !legacyReceipt) fail(403,'当前账号无权对这份申请执行该操作。');
  }
  if (!from.includes(request.state)) fail(409, '申请状态已变化，请刷新后查看。');
  if (action === 'submit') {
    const requested = text(input.teamId ?? request.teamId,'所属组',64);
    if (override && !user.superAdmin && requested !== request.teamId) fail(403,'代办只能提交原车组的申请。');
    const teamId = applicantTeam(user,requested,true);
    if (!reviewLeads(teamId).length)
      fail(409,'请管理员先为该组指定审核组长，再提交申请。');
    if (teamId !== request.teamId) db.prepare('UPDATE pc_requests SET team_id=? WHERE id=?').run(teamId,id);
  }
  if (action === 'approve') {
    if (!manualChiefs().length) fail(409,'请管理员先在「负责人设置」指定采购总负责人，申请仍在组长待办中。');
    if (!db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(id)) {
      fail(409, '本单有效货品均已单独退回，无需再审批通过。');
    }
  }
  if (action==='chiefReject' && db.prepare('SELECT 1 FROM pc_items i JOIN pc_quote_lines q ON q.item_id=i.id WHERE i.request_id=? LIMIT 1').get(id)) fail(409,'有送报历史的申请请在铨洲报价中按零件退回。');
  if (action === 'orderReject') {
    if (db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(id)) {
      fail(409, '该申请已有物料拍照入库，无法退回修改。');
    }
    if (db.prepare('SELECT 1 FROM pc_parcels WHERE request_id=? LIMIT 1').get(id) || request.orderReference || request.trackingNumber) {
      fail(409, '仅「未下单」状态的采购单可退回给申请人；若厂家取消订单，请先移除关联包裹后再退回。');
    }
  }
  const rejected = action === 'reject' || action === 'chiefReject' || action === 'orderReject';
  const note = text(input.note, rejected ? '退回原因' : '操作备注', 2000, rejected);
  const at = now();
  if (action === 'submit' && revisionSource(id)) {
    const fix = text(request.notes,'修复说明',4000,true);
    const part = detail(user,id).items[0];
    db.prepare('INSERT INTO pc_revision_history(request_id,file_id,drawing_file_id,snapshot,note,created_at) VALUES(?,?,?,?,?,?)')
      .run(id,part.fileId,part.drawingFileId,JSON.stringify({quantity:part.quantity,category:part.category,process:part.process,material:part.material,spec:part.spec,threads:part.threads,plainHoles:part.plainHoles}),fix,at);
  }
  if (action === 'order' || action === 'chiefApprove') {
    orderable(id);
    const reference = text(input.orderReference, '订单编号', 200, action === 'order');
    const supplier = text(input.supplier, '供应商', 200);
    const tracking = text(input.trackingNumber, '物流单号', 200);
    db.prepare('UPDATE pc_requests SET order_reference=?,supplier=?,tracking_number=? WHERE id=?').run(reference, supplier, tracking, id);
    syncRequestOrderParcel(id, user.id, { orderReference: reference, supplier, trackingNumber: tracking, trusted: true }, at);
  }
  if (action === 'orderReject') {
    const affectedBatches = db.prepare(`SELECT DISTINCT batch_id FROM pc_quote_lines
      WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`).all(id).map(r => r.batch_id);
    db.prepare(`DELETE FROM pc_quote_lines
      WHERE item_id IN (SELECT id FROM pc_items WHERE request_id=?) AND state<>'returned'`).run(id);
    for (const batchId of affectedBatches) {
      if (!db.prepare('SELECT 1 FROM pc_quote_lines WHERE batch_id=? LIMIT 1').get(batchId)) {
        db.prepare('DELETE FROM pc_quotes WHERE id=?').run(batchId);
      }
    }
    db.prepare("UPDATE pc_requests SET order_reference='',supplier='',tracking_number='' WHERE id=?").run(id);
  }
  if (action === 'receive') {
    syncRequestOrderParcel(id, user.id, { markArrived: true, trusted: true }, at);
  }
  db.prepare('UPDATE pc_requests SET state=?,updated_at=? WHERE id=?').run(to, at, id);
  reconcileSyncedPackages();
  logEvent(id, action, user, note, override, at);
  return {request: detail(user, id)};
}

function inventory(params) {
  const query = text(params.get('q'), '搜索词', 200);
  const kind = params.get('kind') || '';
  if (kind && !['standard', 'machining'].includes(kind)) fail(400, '未知库存类别。');
  const category = params.get('category') || '';
  if (category && !categories.includes(category)) fail(400, '未知的采购类别。');
  const bindings = {$q:query, $kind:kind, $category:category};
  const filter = "($kind='' OR kind=$kind) AND ($category='' OR category=$category)";
  const specOrLocation = 'instr(lower(spec),lower($q)) OR instr(lower(location),lower($q)) OR instr(lower(unit),lower($q))';
  const items = db.prepare(`SELECT id,kind,category,name,spec,unit,quantity,location,updated_at AS updatedAt FROM pc_inventory
    WHERE ${filter} AND ($q='' OR instr(lower(name),lower($q)) OR ${specOrLocation})
    ORDER BY name,spec,location,unit,id`).all(bindings);
  const receipts = db.prepare(`SELECT * FROM (
    SELECT s.id,s.request_id AS requestId,r.title AS requestTitle,t.name AS teamName,
      s.kind,${categorySql('i')} AS category,s.item_name AS itemName,s.spec,s.unit,
      s.quantity,s.location,s.actor_name AS actorName,s.created_at AS createdAt,s.feishu_status AS feishuStatus
    FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
    JOIN pc_requests r ON r.id=s.request_id JOIN pc_teams t ON t.id=r.team_id)
    WHERE ${filter} AND ($q='' OR instr(lower(itemName),lower($q)) OR instr(lower(requestId),lower($q))
      OR instr(lower(actorName),lower($q)) OR instr(lower(teamName),lower($q)) OR ${specOrLocation})
    ORDER BY createdAt DESC,id DESC`).all(bindings);
  return {items, receipts};
}
const maxImageDimension = 16384;

function isValidPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngMagic)) return false;
  let offset = 8;
  let sawIhdr = false, sawIdat = false, sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > bytes.length) return false;
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = bytes.readUInt32BE(dataStart);
      const height = bytes.readUInt32BE(dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      const validDepths = { 0: [1,2,4,8,16], 2: [8,16], 3: [1,2,4,8], 4: [8,16], 6: [8,16] }[colorType];
      if (!validDepths || !validDepths.includes(bitDepth) || compression !== 0 || filter !== 0 || interlace > 1) return false;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      if (length > 0) sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) return false;
      sawIend = true;
      break;
    }
    offset += 12 + length;
  }
  return sawIhdr && sawIdat && sawIend;
}

function isValidJpeg(bytes) {
  if (bytes.length < 20 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  let sawSof = false, sawSos = false, sawEoi = false;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset++];
    if (marker === 0xd9) { sawEoi = true; break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return false;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) return false;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 8) return false;
      const precision = bytes[offset + 2];
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      const comps = bytes[offset + 7];
      if (![8, 12, 16].includes(precision) || !width || !height || width > maxImageDimension || height > maxImageDimension || comps < 1 || comps > 4) {
        return false;
      }
      sawSof = true;
    }
    offset += segLen;
    if (marker === 0xda) {
      sawSos = true;
      const scanStart = offset;
      let foundMarker = false;
      while (offset + 1 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        if (next >= bytes.length) return false;
        const m = bytes[next];
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) { offset = next + 1; continue; }
        foundMarker = true;
        break;
      }
      if (!foundMarker || offset <= scanStart) return false;
    }
  }
  return sawSof && sawSos && sawEoi;
}

function isValidWebp(bytes) {
  if (bytes.length < 20) return false;
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') return false;
  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 > bytes.length) return false;
  const limit = riffSize + 8;
  let offset = 12;
  let sawValidImage = false;
  let sawVp8x = false;
  while (offset + 8 <= limit) {
    const fourcc = bytes.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const padded = chunkSize + (chunkSize & 1);
    if (dataStart + chunkSize > limit) return false;
    if (fourcc === 'VP8 ') {
      if (chunkSize < 10) return false;
      const frameTag = bytes[dataStart] | (bytes[dataStart + 1] << 8) | (bytes[dataStart + 2] << 16);
      if ((frameTag & 1) !== 0) return false;
      if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) return false;
      const width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawValidImage = true;
    } else if (fourcc === 'VP8L') {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return false;
      const bits = bytes.readUInt32LE(dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawValidImage = true;
    } else if (fourcc === 'VP8X') {
      if (chunkSize !== 10) return false;
      const width = (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16)) + 1;
      const height = (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16)) + 1;
      if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
      sawVp8x = true;
    } else if (fourcc === 'ANMF' && sawVp8x) {
      if (chunkSize < 24) return false;
      sawValidImage = true;
    }
    offset = dataStart + padded;
  }
  return sawValidImage;
}

function isValidGif(bytes) {
  if (bytes.length < 20) return false;
  const head = bytes.subarray(0, 6).toString('ascii');
  if (head !== 'GIF87a' && head !== 'GIF89a') return false;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!width || !height || width > maxImageDimension || height > maxImageDimension) return false;
  const packed = bytes[10];
  let offset = 13;
  if (packed & 0x80) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (offset >= bytes.length) return false;
  let sawImage = false;
  let sawTrailer = false;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) { sawTrailer = true; break; }
    if (block === 0x21) {
      if (offset >= bytes.length) return false;
      offset++; // extension label
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        offset += subLen;
        if (offset > bytes.length) return false;
      }
    } else if (block === 0x2c) {
      if (offset + 9 > bytes.length) return false;
      const imgW = bytes.readUInt16LE(offset + 4);
      const imgH = bytes.readUInt16LE(offset + 6);
      const imgPacked = bytes[offset + 8];
      if (!imgW || !imgH || imgW > maxImageDimension || imgH > maxImageDimension) return false;
      offset += 9;
      if (imgPacked & 0x80) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (offset >= bytes.length) return false;
      const minCodeSize = bytes[offset++];
      if (minCodeSize < 2 || minCodeSize > 12) return false;
      let sawData = false;
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        sawData = true;
        offset += subLen;
        if (offset > bytes.length) return false;
      }
      if (!sawData) return false;
      sawImage = true;
    } else {
      return false;
    }
  }
  return sawImage && sawTrailer;
}

function detectImageFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20) return null;
  if (isValidPng(bytes)) return { mime: 'image/png', ext: '.png', exts: ['.png'] };
  if (isValidJpeg(bytes)) return { mime: 'image/jpeg', ext: '.jpg', exts: ['.jpg', '.jpeg'] };
  if (isValidWebp(bytes)) return { mime: 'image/webp', ext: '.webp', exts: ['.webp'] };
  if (isValidGif(bytes)) return { mime: 'image/gif', ext: '.gif', exts: ['.gif'] };
  return null;
}

function fileName(value, kind = '') {
  const name = text(value, '附件名', 255, true);
  if (/[\/\\:\x00-\x1f\x7f]/.test(name)) fail(400, '附件文件名包含无效字符。');
  const ext = extname(name).toLowerCase();
  if (kind === 'gerber') {
    if (ext !== '.zip') fail(400, 'PCB 制板文件请上传 .zip 格式的 Gerber 压缩包。');
    return name;
  }
  if (kind === 'image') {
    if (!imageExtensions.includes(ext)) fail(400, '参考图片仅支持 PNG、JPG、WebP 或 GIF 格式。');
    return name;
  }
  if (!['.step', '.stp', '.dwg'].includes(ext)) {
    fail(400, '请提供 STEP、STP 或 DWG 文件的原始文件名。');
  }
  return name;
}

async function upload(req, params, owner) {
  const kind = params.get('kind') || '';
  if (kind && kind !== 'gerber' && kind !== 'image') fail(400, '未知的附件用途。');
  let name = fileName(params.get('name'), kind);
  const limit = kind === 'image' ? imageLimit : fileLimit;
  const limitMsg = kind === 'image' ? '每张参考图片上限为 16 MiB。' : '附件大小上限为 64 MiB。';
  if (Number(req.headers['content-length']) > limit) fail(413, limitMsg);
  if (/^(application\/json|multipart\/form-data)\b/i.test(req.headers['content-type'] || '')) fail(415, '请直接发送文件字节。');
  const id = randomUUID(), path = join(fileDirectory, id);
  await mkdir(fileDirectory, {recursive: true});
  const handle = await open(path, 'wx', 0o600);
  const digest = createHash('sha256');
  let size = 0;
  async function* chunks() {
    // Keep the connection available for the 413 response when a chunked upload crosses the limit.
    for await (const chunk of req.iterator({destroyOnReturn: false})) {
      size += chunk.length;
      if (size > limit) fail(413, limitMsg);
      digest.update(chunk);
      yield chunk;
    }
    if (size === 0) fail(400, '文件为空。');
  }
  try {
    try {
      await handle.writeFile(chunks());
      await handle.sync();
    } finally {
      await handle.close();
    }
    let mimeType = '';
    if (kind === 'gerber') {
      let entries = 0, expanded = 0, realFiles = 0;
      let unpacked;
      try {
        unpacked = unzipSync(await readFile(path), {
          filter(info) {
            const rel = String(info.name || '').replaceAll('\\', '/');
            if (!rel || rel.startsWith('/') || rel.includes(':') || rel.split('/').some(seg => seg === '..')) {
              fail(400, 'Gerber 压缩包内包含不安全的文件路径。');
            }
            if (++entries > 500 || (expanded += info.originalSize || 0) > 256 * 1024 * 1024 || (info.originalSize || 0) > 64 * 1024 * 1024) {
              fail(413, 'Gerber 压缩包最多 500 个文件，解压后总大小不超过 256 MiB。');
            }
            return !rel.endsWith('/');
          }
        });
      } catch (error) {
        if (error.status) throw error;
        fail(400, '无法读取 Gerber 压缩包，请上传有效的未加密 .zip 文件。');
      }
      for (const [entryName, data] of Object.entries(unpacked)) {
        if (!entryName.endsWith('/') && data.byteLength > 0) realFiles++;
      }
      if (!realFiles) fail(400, 'Gerber 压缩包内没有有效的制板文件。');
    } else if (kind === 'image') {
      const detected = detectImageFormat(await readFile(path));
      if (!detected) fail(400, '无法识别图片内容，请上传有效的 PNG、JPG、WebP 或 GIF 图片。');
      mimeType = detected.mime;
      const curExt = extname(name).toLowerCase();
      if (!detected.exts.includes(curExt)) {
        const baseName = name.slice(0, Math.max(1, name.length - curExt.length)).slice(0, 255 - detected.ext.length);
        name = baseName + detected.ext;
      }
    }
    // Registration follows a complete write and a second credential check on long uploads.
    if (account(req).id !== owner.id) fail(403, '上传账号已变更。');
    const sha256 = digest.digest('hex');
    db.prepare('INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at,mime_type) VALUES(?,?,?,?,?,?,?)')
      .run(id, owner.id, name, size, sha256, now(), mimeType);
    return {file: {id, name, size, sha256, ...(mimeType ? {mimeType} : {}), url: `/api/procurement/files/${id}`}};
  } catch (error) {
    req.resume();
    await unlink(path).catch(() => {});
    throw error;
  }
}

function authorizeFile(user, id) {
  const file = db.prepare('SELECT owner_id,name,size,has_thumb AS hasThumb,mime_type AS mimeType FROM pc_files WHERE id=?').get(id);
  if (!file) fail(404, '找不到可访问的附件。');
  if ((user.role !== 'admin' || user.personalOnly) && file.owner_id !== user.id) {
    const args = {...scope(user), $id: id};
    const allowed = db.prepare(`SELECT 1 FROM pc_items i JOIN pc_requests r ON r.id=i.request_id
      WHERE (i.file_id=$id OR i.drawing_file_id=$id OR i.archive_file_id=$id) AND ${visibleScope} LIMIT 1`).get(args) ||
      db.prepare(`SELECT 1 FROM pc_item_images im JOIN pc_items i ON i.id=im.item_id JOIN pc_requests r ON r.id=i.request_id
      WHERE im.file_id=$id AND ${visibleScope} LIMIT 1`).get(args) ||
      db.prepare(`SELECT 1 FROM pc_request_images ri JOIN pc_requests r ON r.id=ri.request_id
      WHERE ri.file_id=$id AND ${visibleScope} LIMIT 1`).get(args);
    const history = !allowed && db.prepare(`SELECT 1 FROM pc_revision_history h JOIN pc_requests r ON r.id=h.request_id
      WHERE (h.file_id=$id OR h.drawing_file_id=$id) AND ${visibleScope} LIMIT 1`).get(args);
    if (!allowed && !history) fail(404, '找不到可访问的附件。');
  }
  return file;
}

async function download(user, res, id, params) {
  const file = authorizeFile(user, id);
  let handle;
  try { handle = await open(join(fileDirectory, id), 'r'); }
  catch (error) { if (error.code === 'ENOENT') fail(404, '存储中找不到该附件。'); throw error; }
  try {
    const name = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    const isSafeImage = imageMimes.has(file.mimeType);
    const forceDownload = params?.get('download') === '1';
    const contentType = isSafeImage ? file.mimeType : 'application/octet-stream';
    const disposition = isSafeImage && !forceDownload ? 'inline' : 'attachment';
    res.writeHead(200, {'Content-Type': contentType, 'Content-Length': file.size,
      'Content-Disposition': `${disposition}; filename*=UTF-8''${name}`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'});
    await pipeline(handle.createReadStream({autoClose:false}), res);
  } finally { await handle.close(); }
}

async function serveThumb(user, res, id) {
  const file = authorizeFile(user, id);
  if (!/\.(step|stp)$/i.test(file.name)) fail(404, '尚未生成零件缩略图。');
  let handle;
  try { handle = await open(join(thumbDirectory, id + '.png'), 'r'); }
  catch (error) { if (error.code === 'ENOENT') fail(404, '尚未生成零件缩略图。'); throw error; }
  try {
    const info = await handle.stat();
    res.writeHead(200, {'Content-Type': 'image/png', 'Content-Length': info.size,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'});
    await pipeline(handle.createReadStream({autoClose:false}), res);
  } finally { await handle.close(); }
}

async function saveThumb(req, params, user, id) {
  requireOrigin(req);
  const file = authorizeFile(user, id);
  if (!/\.(step|stp)$/i.test(file.name)) fail(400, '仅 STEP/STP 模型支持三维缩略图缓存。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > thumbLimit) fail(413, '缩略图大小超出限制。');
    chunks.push(chunk);
  }
  if (file.hasThumb) return {ok: true};
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 32 || !bytes.subarray(0, 8).equals(pngMagic) || !bytes.includes(Buffer.from('IEND'))) {
    fail(400, '请上传有效的 PNG 缩略图。');
  }
  await mkdir(thumbDirectory, {recursive: true});
  const finalPath = join(thumbDirectory, `${id}.png`);
  try {
    const handle = await open(finalPath, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
  } catch (error) {
    if (error.code === 'EEXIST') return {ok: true};
    await unlink(finalPath).catch(() => {});
    throw error;
  }
  const rawDims = String(params.get('dims') || '').trim();
  let validDims = '';
  if (rawDims) {
    const nums = rawDims.split(',').map(Number);
    if (nums.length === 3 && nums.every(n => Number.isFinite(n) && n > 0 && n < 100000)) {
      validDims = nums.map(n => n.toFixed(2)).join(',');
    }
  }
  const thumbRes = db.prepare('UPDATE pc_files SET has_thumb=1, dimensions=CASE WHEN dimensions=\'\' THEN ? ELSE dimensions END WHERE id=?')
    .run(validDims, id);
  if (!thumbRes.changes) {
    await unlink(finalPath).catch(() => {});
  }
  return {ok: true};
}

async function importTable(req, params, owner) {
  requireOrigin(req);
  let parsed;
  if (params.get('format') === 'paste') {
    const input = object(await body(req, 4 * 1024 * 1024), '表格');
    parsed = await parseProcurementImport(Buffer.from(text(input.text,'表格',4 * 1024 * 1024,true)), 'table.tsv', true);
  } else {
    const chunks = []; let size = 0;
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size += chunk.length;
      if (size > importLimit) fail(413, '整包大小上限为 128 MiB。');
      chunks.push(chunk);
    }
    if (!size) fail(400, '导入文件为空。');
    parsed = await parseProcurementImport(Buffer.concat(chunks), text(params.get('name'),'文件名',500,true));
  }
  const stored = [], memo = new Map();
  async function save(file) {
    if (!file) return null;
    if (memo.has(file)) return memo.get(file);
    const id = randomUUID(), name = fileName(posix.basename(file.name));
    const path = join(fileDirectory,id);
    await writeFile(path,file.bytes,{flag:'wx',mode:0o600});
    stored.push({id,name,path,size:file.bytes.length,sha256:createHash('sha256').update(file.bytes).digest('hex')});
    memo.set(file,id); return id;
  }
  try {
    await mkdir(fileDirectory,{recursive:true});
    for (const item of parsed.items) {
      const pair = item._pair;
      if (pair) {
        item.fileId = await save(pair.model); item.drawingFileId = await save(pair.drawing);
        item._stepName = pair.model ? posix.basename(pair.model.name) : '';
        item._drawingName = pair.drawing ? posix.basename(pair.drawing.name) : '';
      }
      delete item._pair;
    }
    if (account(req).id !== owner.id) fail(403,'导入账号已变更。');
    transaction(() => {
      const insert = db.prepare('INSERT INTO pc_files(id,owner_id,name,size,sha256,created_at) VALUES(?,?,?,?,?,?)');
      for (const file of stored) insert.run(file.id,owner.id,file.name,file.size,file.sha256,now());
    });
    return {items:parsed.items,warnings:parsed.warnings,sourceName:params.get('name') || '粘贴表格',attachmentCount:stored.length};
  } catch (error) { await Promise.allSettled(stored.map(file => unlink(file.path))); throw error; }
}
function csvValue(value) {
  let text = String(value ?? '');
  if (/^[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"','""') + '"';
}
async function exportItems(req, res, user) {
  requireOrigin(req);
  const input = object(await body(req), '导出');
  if (!Array.isArray(input.itemIds) || !input.itemIds.length || input.itemIds.length > 1000) fail(400,'请选择 1～1000 个明细导出。');
  const ids = [...new Set(input.itemIds.map(id => text(id,'明细 ID',64,true)))];
  const bindings = scope(user);
  ids.forEach((id,index) => { bindings['$item' + index] = id; });
  const rows = db.prepare('SELECT i.*,r.title,r.created_at,COALESCE(NULLIF(u.display_name,\'\'),u.username) AS applicantName,sr.actor_name AS receivedBy,sr.created_at AS receivedAt,sr.location AS stockLocation ' + summaryFrom + ' JOIN pc_items i ON i.request_id=r.id LEFT JOIN pc_stock_receipts sr ON sr.item_id=i.id WHERE ' + visible + ' AND i.id IN (' + ids.map((_,i) => '$item' + i).join(',') + ') ORDER BY r.created_at DESC,r.rowid,i.ordinal').all(bindings);
  if (rows.length !== ids.length) fail(404,'部分明细不存在或无权导出，请刷新列表。');
  const itemImagesMap = loadItemImagesMap(rows.map(r => r.id));
  const reqImagesMap = loadRequestImagesMap([...new Set(rows.map(r => r.request_id))]);
  const inboundAt = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}) : '';
  const columns = ['日期','提交人','申请批次','采购类别','厂商/渠道','物料名称','规格','单件备注','数量','单位','预算单价（元）','购买链接','材料','入库人','入库时间','库位'];
  const csv = '\uFEFF' + [columns, ...rows.map(row => [new Date(row.created_at).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}),row.applicantName,row.title,itemCategory(row),row.vendor || '',row.name,row.spec,row.note || '',row.quantity,row.unit,(row.unit_price_cents / 100).toFixed(2),row.url,row.material,row.receivedBy || '',inboundAt(row.receivedAt),row.stockLocation || ''])].map(row => row.map(csvValue).join(',')).join('\r\n');
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(csv,'utf8'),'BOM.csv');
  const segment = value => (String(value).replace(/[\\/<>:"|?*\x00-\x1f]/g,'_').replace(/^\.+$/,'_').slice(0,100) || '未命名');
  const segmentFile = rawName => {
    const sanitized = String(rawName || '').replace(/[\\/<>:"|?*\x00-\x1f]/g,'_').replace(/^\.+$/,'_');
    if (!sanitized) return '未命名';
    if (sanitized.length <= 100) return sanitized;
    const rawExt = extname(sanitized);
    const ext = rawExt.length <= 16 ? rawExt : '';
    const stem = sanitized.slice(0, sanitized.length - ext.length).slice(0, Math.max(1, 100 - ext.length));
    return (stem || '未命名') + ext;
  };
  const usedPaths = new Set(['bom.csv']);
  const uniqueZipPath = (dir, rawName) => {
    const clean = segmentFile(rawName);
    let candidate = `${dir}/${clean}`;
    if (!usedPaths.has(candidate.toLowerCase())) { usedPaths.add(candidate.toLowerCase()); return candidate; }
    const ext = extname(clean);
    const stem = clean.slice(0, clean.length - ext.length);
    for (let n = 2; ; n++) {
      candidate = `${dir}/${stem}_${n}${ext}`;
      if (!usedPaths.has(candidate.toLowerCase())) { usedPaths.add(candidate.toLowerCase()); return candidate; }
    }
  };
  const addedReqDirs = new Set();
  for (const row of rows) {
    const day = new Date(row.created_at).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    const reqFolder = [day,segment(row.applicantName),segment(row.title) + '_' + row.request_id.slice(0,8)].join('/');
    const folder = [reqFolder,segment(itemCategory(row)),String(row.ordinal + 1).padStart(3,'0') + '_' + segment(row.name)].join('/');
    for (const id of [row.file_id,row.drawing_file_id,row.archive_file_id].filter(Boolean)) {
      const file = db.prepare('SELECT name FROM pc_files WHERE id=?').get(id);
      if (file) zip.addFile(join(fileDirectory,id),uniqueZipPath(folder, file.name));
    }
    for (const img of (itemImagesMap.get(row.id) || [])) {
      zip.addFile(join(fileDirectory,img.id),uniqueZipPath(folder, img.name));
    }
    if (!addedReqDirs.has(row.request_id)) {
      addedReqDirs.add(row.request_id);
      for (const img of (reqImagesMap.get(row.request_id) || [])) {
        zip.addFile(join(fileDirectory,img.id),uniqueZipPath(reqFolder + '/采购单附图', img.name));
      }
    }
  }
  return sendZip(res,zip,'gitpolar-procurement.zip');
}
async function sendZip(res,zip,filename) {
  res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':`attachment; filename="${filename}"`,'Cache-Control':'private, no-store'});
  zip.on('error',error => zip.outputStream.destroy(error));
  zip.end();
  await pipeline(zip.outputStream,res);
}
function quotePackage(res,batch) {
  const activeLines = batch.lines.filter(line => line.state !== 'cancelled' && !line.requestTrashedAt);
  if (!activeLines.length) fail(409, '该报价批次中已无有效的未撤销零件可打包。');
  const zip=new ZipFile();
  const table=[['送报文件','零件','类别','数量','材料','加工要求','攻丝孔位与螺纹规格','不攻丝孔位','单件备注']];
  for(const row of activeLines) {
    zip.addFile(join(fileDirectory,row.fileId),'STEP/'+row.deliveryName);
    table.push([row.deliveryName,row.name,row.process,row.quantity,row.material,row.spec,JSON.stringify(row.threads),JSON.stringify(row.plainHoles),row.note || '']);
  }
  zip.addBuffer(Buffer.from('\uFEFF'+table.map(row=>row.map(csvValue).join(',')).join('\r\n')),'BOM.csv');
  return sendZip(res,zip,'gitpolar-quanzhou-'+batch.id+'.zip');
}
function bridgePackage(res,user) {
  if(!canQuote(user)) fail(403,'只有采购负责人可以下载报价助手。');
  const zip=new ZipFile();
  const origins = [origin,...originAliases].map(url=>url.origin);
  zip.addBuffer(Buffer.from('globalThis.gitpolarQuoteOrigins = '+JSON.stringify(origins)+';'), 'origin.js');
  for(const name of ['manifest.json','bridge.js']) {
    zip.addFile(fileURLToPath(new URL('../procurement/quanzhou-bridge/'+name,import.meta.url)),name);
  }
  return sendZip(res,zip,'gitpolar-quanzhou-bridge.zip');
}

// `changed` is the Git repository SSE publisher. Procurement data is scoped per account.
export async function procurementApi(req, res, pathname, params, changed) {
  const signed = account(req);
  req.procurementIdentity = {id:signed.id,membership:await procurementMembership(signed)};
  const user = account(req);
  const route = pathname.slice('/api/procurement'.length);
  const read = fn => json(res, transaction(fn, false));
  async function write(fn, status = 200) {
    const input = object(await body(req, 8 * 1024 * 1024), '请求');
    const result = transaction(() => fn(account(req), input));
    return json(res, result, status);
  }
  if (route === '/quotes' && req.method === 'POST') return write((actor,input)=>({batch:quotes.create(actor,input)}),201);
  if (route==='/quote-bridge' && req.method==='GET') return bridgePackage(res,user);
  const quoteMatch = /^\/quotes\/([\w-]+)(\/results|\/package)?$/.exec(route);
  if (quoteMatch) {
    const [,id,results]=quoteMatch;
    if (!results && req.method==='GET') return read(()=>({batch:quotes.batch(user,id)}));
    if (results==='/package' && req.method==='GET') return quotePackage(res,transaction(()=>quotes.batch(user,id),false));
    if (results==='/results' && req.method==='POST') return write((actor,input)=>({batch:quotes.update(actor,id,input)}));
  }
  if (route === '/workbench' && req.method === 'GET') return read(() => workbench(user,params));
  if (route === '/progress-overview' && req.method === 'GET') return read(() => logistics.progressOverview(user, params));
  if (route === '/inbox' && req.method === 'GET') return read(() => ({requests:pendingRequests(user), arrivedRequests:logistics.arrivedPickupRequests(user)}));
  if (route === '/trash' && req.method === 'GET') {
    await purgeExpiredTrashedRequests();
    return read(() => listTrashRequests(user, params));
  }
  const trashItemMatch = /^\/trash\/([\w-]+)$/.exec(route);
  if (trashItemMatch && req.method === 'DELETE') {
    return json(res, await deleteTrashedRequest(account(req), trashItemMatch[1]));
  }
  if (route === '/mcp/status' && req.method === 'GET') return read(() => logistics.mcpStatus(user));
  if (route === '/mcp/packages' && req.method === 'GET') return read(() => logistics.listMyMcpPackages(user, params));
  if (route === '/mcp/parse-sms' && req.method === 'POST') return write((actor, input) => {
    if (!isCainiaoManager(actor)) fail(403, '只有已任命的菜鸟驿站负责人可以使用菜鸟驿站 MCP。');
    return {parsed: extractPickupFromText(text(input.text, '短信内容', 1000, true))};
  });
  if (route === '/mcp/ingest' && req.method === 'POST') return write((actor, input) => logistics.ingestPackages(actor, input.packages));
  if (route === '/mcp/login' && req.method === 'POST') {
    const input = object(await body(req, 64 * 1024), '登录请求');
    return json(res, await logistics.triggerMcpLogin(account(req), input));
  }
  if (route === '/mcp/qr-session') {
    if (req.method === 'POST') {
      const input = object(await body(req, 64 * 1024), '扫码会话请求');
      return json(res, await logistics.startQrSession(account(req), input));
    }
    if (req.method === 'GET') {
      return json(res, await logistics.pollQrSession(user));
    }
    if (req.method === 'DELETE') {
      return json(res, await logistics.cancelQrSession(account(req)));
    }
  }
  if (route === '/mcp/sync' && req.method === 'POST') {
    const input = object(await body(req, 64 * 1024), '同步请求');
    return json(res, await logistics.syncFromMcp(account(req), input, fn => transaction(fn, true)));
  }
  const parcelMatch = /^\/requests\/([\w-]+)\/parcels(?:\/([\w-]+))?$/.exec(route);
  if (parcelMatch) {
    const [, reqId, parcelId] = parcelMatch;
    if (!parcelId && req.method === 'POST') return write((actor, input) => logistics.addParcel(actor, reqId, input), 201);
    if (parcelId && req.method === 'PATCH') return write((actor, input) => logistics.updateParcel(actor, reqId, parcelId, input));
    if (parcelId && req.method === 'DELETE') return json(res, transaction(() => logistics.removeParcel(account(req), reqId, parcelId)));
  }
  if (route === '/reports' && req.method === 'GET') return read(() => ({requests:reportRequests(user,params), items:reportItems(user,params)}));
  if (route === '/reports/export' && req.method === 'GET') return exportReport(res,user,params);
  if (route === '/imports' && req.method === 'POST') return json(res,await importTable(req,params,user),201);
  if (route === '/export' && req.method === 'POST') return exportItems(req,res,user);
  if (route === '/meta' && req.method === 'GET') return read(() => meta(user));
  if (route === '/teams' && req.method === 'POST') return write(createTeam, 201);
  if (route === '/chief' && req.method === 'PUT') return write(setChief);
  if (route === '/chiefs' && req.method === 'POST') return write(addChief, 201);
  if (route === '/chiefs' && req.method === 'PATCH') return write(changeChief);
  if (route === '/chiefs' && req.method === 'DELETE') return write(removeChief);
  if (route === '/cainiao-manager' && req.method === 'PUT') return write(setCainiaoManager);
  if (route === '/cainiao-managers' && req.method === 'POST') return write(addCainiaoManager, 201);
  if (route === '/cainiao-managers' && req.method === 'PATCH') return write(changeCainiaoManager);
  if (route === '/cainiao-managers' && req.method === 'DELETE') return write(removeCainiaoManager);
  if (route === '/assignments' && req.method === 'PUT') return write(assign);
  if (route === '/assignments' && req.method === 'PATCH') return write(changeTeamLeader);
  if (route === '/assignments' && req.method === 'DELETE') return write(removeAssignment);
  if (route === '/requests') {
    if (req.method === 'POST') return write(createRequest, 201);
    if (req.method === 'GET') return read(() => ({requests: listRequests(user, params)}));
  }
  const requestMatch = /^\/requests\/([\w-]+)(\/actions|\/trash|\/restore)?$/.exec(route);
  if (requestMatch) {
    const [, id, sub] = requestMatch;
    if (sub === '/actions' && req.method === 'POST') return write((actor, input) => act(actor, id, input));
    if (sub === '/trash' && req.method === 'POST') return write((actor, input) => trashRequest(actor, id, input));
    if (sub === '/restore' && req.method === 'POST') return write((actor, input) => restoreRequest(actor, id, input));
    if (!sub && req.method === 'PATCH') return write((actor, input) => editRequest(actor, id, input));
    if (!sub && req.method === 'GET') {
      const includeTrashed = params.get('includeTrashed') === '1';
      return read(() => ({request: detail(user, id, { allowTrashed: includeTrashed })}));
    }
  }
  if (route === '/files' && req.method === 'POST') return json(res, await upload(req, params, user), 201);
  const fileMatch = /^\/files\/([\w-]+)(\/thumb)?$/.exec(route);
  if (fileMatch) {
    const [, id, thumb] = fileMatch;
    if (!thumb && req.method === 'GET') return download(user, res, id, params);
    if (thumb && req.method === 'GET') return serveThumb(user, res, id);
    if (thumb && req.method === 'PUT') return json(res, await saveThumb(req, params, user, id));
  }
  if (route === '/inventory' && req.method === 'GET') {
    if (user.personalOnly && !canManageWarehouse(user)) fail(403,'此账号可访问采购申请。');
    return read(() => inventory(params));
  }
  fail(404, '找不到采购接口。');
}
