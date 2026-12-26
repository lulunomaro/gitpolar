import { db } from '../store.mjs';
import { ensureColumn, runMigrationOnce } from '../core/migrations.mjs';

export const logisticsStages = ['ordered', 'pending_shipment', 'shipped', 'in_transit', 'arrived'];

export const logisticsStageLabels = {
  unplaced: '未下单',
  ordered: '已下单',
  pending_shipment: '待发货',
  shipped: '已发货',
  in_transit: '运输中',
  arrived: '到货',
};

export const stageRank = {
  ordered: 0,
  pending_shipment: 1,
  shipped: 2,
  in_transit: 3,
  arrived: 4,
};

export const SQL_IN_CHUNK = 500;

export function initProcurementLogisticsSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pc_mcp_packages (
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      source TEXT NOT NULL,
      order_id TEXT NOT NULL DEFAULT '',
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      seller TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL CHECK(stage IN ('ordered','pending_shipment','shipped','in_transit','arrived')),
      pickup_code TEXT NOT NULL DEFAULT '',
      pickup_station TEXT NOT NULL DEFAULT '',
      last_event TEXT NOT NULL DEFAULT '',
      events_json TEXT NOT NULL DEFAULT '[]',
      item_titles_json TEXT NOT NULL DEFAULT '[]',
      platform_item_ids_json TEXT NOT NULL DEFAULT '[]',
      closed INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY(owner_id, id)
    );
    CREATE INDEX IF NOT EXISTS pc_mcp_packages_owner ON pc_mcp_packages(owner_id, synced_at DESC);

    CREATE TABLE IF NOT EXISTS pc_parcels (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
      mcp_owner_id INTEGER,
      mcp_package_id TEXT,
      order_reference TEXT NOT NULL DEFAULT '',
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      supplier TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL CHECK(stage IN ('ordered','pending_shipment','shipped','in_transit','arrived')),
      pickup_code TEXT NOT NULL DEFAULT '',
      pickup_station TEXT NOT NULL DEFAULT '',
      last_event TEXT NOT NULL DEFAULT '',
      events_json TEXT NOT NULL DEFAULT '[]',
      trusted_match INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pc_parcels_request ON pc_parcels(request_id, created_at);
    CREATE INDEX IF NOT EXISTS pc_parcels_tracking ON pc_parcels(tracking_number) WHERE tracking_number <> '';
    CREATE INDEX IF NOT EXISTS pc_parcels_order_ref ON pc_parcels(order_reference) WHERE order_reference <> '';

    CREATE TABLE IF NOT EXISTS pc_parcel_items (
      parcel_id TEXT NOT NULL REFERENCES pc_parcels(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES pc_items(id) ON DELETE CASCADE,
      PRIMARY KEY(parcel_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS pc_parcel_items_item ON pc_parcel_items(item_id);
  `);

  ensureColumn('pc_mcp_packages', 'hidden', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('pc_mcp_packages', 'item_titles_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('pc_mcp_packages', 'platform_item_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('pc_mcp_packages', 'closed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('pc_parcels', 'trusted_match', 'INTEGER NOT NULL DEFAULT 0');

  // 为已有由采购负责人、菜鸟驿站负责人或管理员创建的包裹补齐可信匹配标记（仅版本化执行一次）
  runMigrationOnce('pc_parcels_trusted_match_v1', () => {
    db.exec(`
      UPDATE pc_parcels SET trusted_match = 1
      WHERE trusted_match = 0 AND (
        mcp_package_id IS NOT NULL
        OR created_by IN (SELECT user_id FROM pc_effective_chiefs)
        OR created_by IN (SELECT user_id FROM pc_cainiao_managers)
        OR created_by IN (SELECT id FROM users WHERE role = 'admin')
      )
    `);
  });
}

initProcurementLogisticsSchema();
