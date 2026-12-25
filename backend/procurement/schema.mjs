/**
 * @file       schema.mjs
 * @brief      采购与 CNC 加工模块常量、SQLite 自定义函数、权威表结构定义、触发器与事务包装。
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { procurementRoot } from '../config.mjs';
import { db } from '../store.mjs';
import { runReadTx, runTx } from '../core/tx.mjs';
import { ensureColumn, hasColumn, runMigrationOnce } from '../core/migrations.mjs';
import { ensureOrgCoreTables } from '../core/schema-org.mjs';
import { itemCategory } from '../procurement-categories.mjs';

export const roles = ['member', 'lead', 'buyer', 'storekeeper'];
export const states = ['draft', 'submitted', 'rejected', 'approved', 'ordered', 'received', 'stocked'];
export const procurementChannels = ['agency', 'public_account'];
export const procurementChannelLabels = { agency: '走公司代理', public_account: '走公账' };
export const cncChannels = ['quanzhou', 'inhouse'];
export const cncChannelLabels = {
  quanzhou: '发铨洲加工（优先6.8活动）',
  inhouse: '找李然加工（队内自加工）',
};
export const invoiceStates = new Set(['approved', 'ordered', 'received', 'stocked']);

export const fileDirectory = join(procurementRoot, 'files');
export const thumbDirectory = join(procurementRoot, 'thumbs');
export const fileLimit = 64 * 1024 * 1024;
export const imageLimit = 16 * 1024 * 1024;
export const invoiceLimit = 32 * 1024 * 1024;
export const thumbLimit = 512 * 1024;
export const maxQuantity = 1_000_000;
export const maxImagesPerItem = 10;
export const maxImagesPerRequest = 10;
export const maxInvoicesPerRequest = 30;
export const maxImageDimension = 16384;

export const imageExtensions = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
export const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const invoiceExtensions = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.ofd', '.xml'];
export const invoiceImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const invoiceMimes = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/ofd',
  'application/xml',
]);

export const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const pdfMagic = Buffer.from('%PDF-');

export const TRASH_RETENTION_DAYS = 30;
export const trashRetentionMs = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const trashCleanupIntervalMs = 60 * 60 * 1000;
export const unreferencedFileGraceMs = 24 * 60 * 60 * 1000;
export const SQL_IN_CHUNK = 500;

export const categorySql = (alias) => `pc_category(${alias}.category,${alias}.kind,${alias}.process)`;

const stockColumns = `
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, spec TEXT NOT NULL, unit TEXT NOT NULL,
  location TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL, category TEXT NOT NULL,
  UNIQUE(kind,name,spec,unit,location,category)`;

/**
 * @brief      采购同步事务统一入口（委托至 core/tx.mjs，彻底消除全局可变计数器）。
 */
export function transaction(work, write = true) {
  return write ? runTx(work) : runReadTx(work);
}

function ensureProcurementTriggers() {
  const expected = [
    'pc_frozen_items_insert',
    'pc_frozen_items_update',
    'pc_frozen_items_delete',
    'pc_frozen_item_images_insert',
    'pc_frozen_item_images_update',
    'pc_frozen_item_images_delete',
    'pc_frozen_request_images_insert',
    'pc_frozen_request_images_update',
    'pc_frozen_request_images_delete',
    'pc_events_no_delete',
  ];
  const upToDate = () => {
    const placeholders = expected.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN (${placeholders})`)
      .all(...expected);
    return rows.length === expected.length && rows.every((r) => String(r.sql || '').includes('trashed_at'));
  };
  if (upToDate()) return;
  runTx(() => {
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

function migrateInventoryCategoriesInTx() {
  if (hasColumn('pc_inventory', 'category')) return;
  db.exec(`CREATE TABLE pc_inventory_by_category (${stockColumns})`);
  const insert = db.prepare(
    'INSERT INTO pc_inventory_by_category(id,kind,name,spec,unit,location,quantity,updated_at,category) VALUES(?,?,?,?,?,?,?,?,?)',
  );
  const split = db.prepare(`SELECT ${categorySql('i')} AS category,SUM(s.quantity) AS quantity,MAX(s.created_at) AS updatedAt
    FROM pc_stock_receipts s JOIN pc_items i ON i.id=s.item_id
    WHERE s.kind=? AND s.item_name=? AND s.spec=? AND s.unit=? AND s.location=? GROUP BY 1 ORDER BY 1`);
  for (const row of db.prepare('SELECT * FROM pc_inventory').iterate()) {
    const key = [row.kind, row.name, row.spec, row.unit, row.location];
    let parts = split.all(...key);
    // 无完整凭证的旧余额只能沿用原分类与数量。
    if (parts.reduce((sum, part) => sum + part.quantity, 0) !== row.quantity) {
      parts = [{ category: itemCategory(row), quantity: row.quantity, updatedAt: row.updated_at }];
    }
    parts.forEach((part, index) =>
      insert.run(index ? randomUUID() : row.id, ...key, part.quantity, part.updatedAt, part.category),
    );
  }
  db.exec('DROP TABLE pc_inventory; ALTER TABLE pc_inventory_by_category RENAME TO pc_inventory');
}

/**
 * @brief      初始化采购与仓储权威数据库 Schema、不可变触发器与版本化库存分类迁移。
 */
export function ensureProcurementSchema() {
  db.function('pc_category', { deterministic: true }, (category, kind, process) =>
    itemCategory({ category, kind, process }),
  );

  // 共享组织表（pc_teams / pc_assignments / pc_routing / pc_chiefs / pc_cainiao_managers 等）由 schema-org 唯一权威管理
  ensureOrgCoreTables();

  // Receipts are also the Feishu outbox. Only their four delivery fields can be updated.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pc_requests (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_id TEXT NOT NULL REFERENCES pc_teams(id),
      applicant_id INTEGER NOT NULL REFERENCES users(id),
      notes TEXT NOT NULL,
      state TEXT NOT NULL
        CHECK(state IN ('draft','submitted','rejected','approved','ordered','received','stocked')),
      order_reference TEXT NOT NULL DEFAULT '',
      tracking_number TEXT NOT NULL DEFAULT '',
      supplier TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      trashed_at TEXT,
      trashed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      trashed_by_name TEXT NOT NULL DEFAULT '',
      trash_type TEXT NOT NULL DEFAULT '',
      trash_reason TEXT NOT NULL DEFAULT '',
      superseded_by_id TEXT REFERENCES pc_requests(id) ON DELETE SET NULL,
      request_kind TEXT NOT NULL DEFAULT 'procurement',
      procurement_channel TEXT NOT NULL DEFAULT '',
      cnc_channel TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS pc_requests_team_state ON pc_requests(team_id,state);
    CREATE INDEX IF NOT EXISTS pc_requests_owner ON pc_requests(applicant_id);

    CREATE TABLE IF NOT EXISTS pc_files (
      id TEXT PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 67108864),
      sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dimensions TEXT NOT NULL DEFAULT '',
      has_thumb INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS pc_items (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES pc_requests(id),
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('standard','machining')),
      name TEXT NOT NULL,
      spec TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
      unit TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
      url TEXT NOT NULL,
      material TEXT NOT NULL,
      process TEXT NOT NULL,
      file_id TEXT REFERENCES pc_files(id),
      drawing_file_id TEXT REFERENCES pc_files(id),
      threads TEXT NOT NULL,
      plain_holes TEXT NOT NULL DEFAULT '[]',
      category TEXT NOT NULL DEFAULT '',
      discipline TEXT NOT NULL DEFAULT '',
      vendor TEXT NOT NULL DEFAULT '',
      archive_file_id TEXT REFERENCES pc_files(id),
      meta TEXT NOT NULL DEFAULT '{}',
      note TEXT NOT NULL DEFAULT '',
      UNIQUE(request_id,ordinal)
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

    CREATE TABLE IF NOT EXISTS pc_request_invoices (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES pc_files(id),
      invoice_no TEXT NOT NULL DEFAULT '',
      amount_cents INTEGER NOT NULL DEFAULT 0 CHECK(amount_cents >= 0),
      note TEXT NOT NULL DEFAULT '',
      uploader_id INTEGER NOT NULL REFERENCES users(id),
      uploader_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pc_request_invoices_req ON pc_request_invoices(request_id, created_at);
    CREATE INDEX IF NOT EXISTS pc_request_invoices_file ON pc_request_invoices(file_id);

    CREATE TABLE IF NOT EXISTS pc_pending_file_deletes (
      file_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pc_events (
      id INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES pc_requests(id),
      action TEXT NOT NULL,
      actor_id INTEGER NOT NULL REFERENCES users(id),
      actor_name TEXT NOT NULL,
      note TEXT NOT NULL,
      admin_override INTEGER NOT NULL CHECK(admin_override IN (0,1)),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pc_events_request ON pc_events(request_id,id);
    CREATE TRIGGER IF NOT EXISTS pc_events_no_edit BEFORE UPDATE ON pc_events
      BEGIN SELECT RAISE(ABORT,'Procurement events are immutable'); END;

    CREATE TABLE IF NOT EXISTS pc_inventory (${stockColumns});

    CREATE TABLE IF NOT EXISTS pc_stock_receipts (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES pc_requests(id),
      item_id TEXT NOT NULL UNIQUE REFERENCES pc_items(id),
      kind TEXT NOT NULL,
      item_name TEXT NOT NULL,
      spec TEXT NOT NULL,
      unit TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
      location TEXT NOT NULL,
      actor_id INTEGER NOT NULL REFERENCES users(id),
      actor_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      feishu_status TEXT NOT NULL DEFAULT 'pending' CHECK(feishu_status IN ('pending','synced','failed')),
      feishu_record_id TEXT,
      feishu_error TEXT,
      feishu_synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS pc_receipts_delivery ON pc_stock_receipts(feishu_status,created_at);
    CREATE INDEX IF NOT EXISTS pc_receipts_request ON pc_stock_receipts(request_id,created_at);
    CREATE TRIGGER IF NOT EXISTS pc_receipts_no_edit BEFORE UPDATE OF
      id,request_id,item_id,kind,item_name,spec,unit,quantity,location,actor_id,actor_name,created_at ON pc_stock_receipts
      BEGIN SELECT RAISE(ABORT,'Stock receipt contents are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS pc_receipts_no_delete BEFORE DELETE ON pc_stock_receipts
      BEGIN SELECT RAISE(ABORT,'Stock receipts are immutable'); END;

    CREATE TABLE IF NOT EXISTS warehouse_photos (
      receipt_id TEXT PRIMARY KEY REFERENCES pc_stock_receipts(id),
      jpeg BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS warehouse_photo_files (
      receipt_id TEXT PRIMARY KEY REFERENCES pc_stock_receipts(id)
    );
  `);

  // 兼容存量旧库的增量列补齐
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
  ensureColumn('pc_requests', 'request_kind', "TEXT NOT NULL DEFAULT 'procurement'");
  ensureColumn('pc_requests', 'procurement_channel', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('pc_requests', 'cnc_channel', "TEXT NOT NULL DEFAULT ''");

  db.exec(`
    CREATE INDEX IF NOT EXISTS pc_items_archive ON pc_items(archive_file_id) WHERE archive_file_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pc_requests_trashed ON pc_requests(trashed_at) WHERE trashed_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pc_requests_kind_state ON pc_requests(request_kind, state);
    CREATE INDEX IF NOT EXISTS pc_requests_channel_state ON pc_requests(procurement_channel, state);
    CREATE INDEX IF NOT EXISTS pc_requests_cnc_channel_state ON pc_requests(cnc_channel, state);
  `);

  ensureProcurementTriggers();
  runMigrationOnce('pc_inventory_categories_v1', migrateInventoryCategoriesInTx);
}
