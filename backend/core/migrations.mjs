/**
 * @file       migrations.mjs
 * @brief      数据库版本化迁移登记表（site_migrations）与安全标识符列升级原语。
 * @note       仅依赖 ../store.mjs 与 ./tx.mjs；全部导出采用函数声明，免疫循环加载 TDZ。
 */

import { db, now } from '../store.mjs';
import { runTx } from './tx.mjs';

function isValidSqlIdentifier(name) {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function assertSqlIdentifier(name, label = 'identifier') {
  if (!isValidSqlIdentifier(name)) {
    throw new TypeError(`[migrations] invalid SQL ${label}: ${String(name)}`);
  }
}

/**
 * @brief      幂等创建 site_migrations 迁移记录表。
 */
export function ensureMigrationsTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS site_migrations (
    key TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
}

/**
 * @brief      查询指定版本键是否已完成迁移。
 */
export function hasMigration(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new TypeError('[migrations] migration key must be a non-empty string');
  }
  ensureMigrationsTable();
  return Boolean(db.prepare('SELECT 1 FROM site_migrations WHERE key = ?').get(key));
}

/**
 * @brief      幂等一次性版本化迁移执行器：锁外快速命中跳过，未命中时在 runTx 写事务锁内二次核验并原子登记。
 * @returns    {{ applied: boolean, result: any }}
 */
export function runMigrationOnce(key, fn) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new TypeError('[migrations] migration key must be a non-empty string');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('[migrations] migration callback must be a function');
  }
  if (hasMigration(key)) {
    return { applied: false, result: undefined };
  }
  return runTx(() => {
    ensureMigrationsTable();
    if (db.prepare('SELECT 1 FROM site_migrations WHERE key = ?').get(key)) {
      return { applied: false, result: undefined };
    }
    const result = fn(db);
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof result.then === 'function'
    ) {
      try {
        result.then(undefined, () => {});
      } catch {
        // 忽略拒绝异常，交由下方 TypeError 统一触发回滚
      }
      throw new TypeError('[migrations] migration callback must be synchronous');
    }
    db.prepare('INSERT INTO site_migrations(key, applied_at) VALUES(?, ?)').run(key, now());
    return { applied: true, result };
  });
}

/**
 * @brief      检查指定数据表是否已存在。
 */
export function hasTable(table) {
  assertSqlIdentifier(table, 'table');
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/**
 * @brief      检查指定数据表是否包含目标列。
 */
export function hasColumn(table, column) {
  if (!isValidSqlIdentifier(table) || !isValidSqlIdentifier(column)) {
    throw new TypeError(`[migrations] invalid SQL identifier: ${String(table)}.${String(column)}`);
  }
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

/**
 * @brief      安全幂等补齐表字段：先做标识符白名单校验与只读快查，缺失时在写事务锁下二次复核执行 ALTER TABLE。
 * @returns    {boolean} 本次实际新增了列返回 true，已存在返回 false
 */
export function ensureColumn(table, column, definition) {
  if (hasColumn(table, column)) return false;
  if (typeof definition !== 'string' || !definition.trim() || /[\0;]/.test(definition)) {
    throw new TypeError(
      `[migrations] invalid column definition for ${String(table)}.${String(column)}`,
    );
  }
  return runTx(() => {
    if (hasColumn(table, column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  });
}
