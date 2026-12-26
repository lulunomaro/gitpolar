/**
 * @file       db.mjs
 * @brief      SQLite 单例数据库连接与时间原语（Layer 0 零业务依赖纯连接层）。
 * @note       仅依赖 Node 标准库与 ../config.mjs；被 core/tx.mjs、core/migrations.mjs、
 *             core/schema-org.mjs 与 store.mjs 单向依赖，彻底消除基础设施层循环导入。
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dataRoot, dbPath } from '../config.mjs';

mkdirSync(dataRoot, { recursive: true });

export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout=5000');

// Concurrent starters can hold read locks while both try to enable WAL. Retry the mode switch outside a transaction.
const deadline = Date.now() + 5000;
for (;;) {
  try {
    db.exec('PRAGMA journal_mode=WAL');
    break;
  } catch (error) {
    if ((error.errcode & 255) !== 5 || Date.now() >= deadline) throw error;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

db.exec('PRAGMA foreign_keys=ON');

export const now = () => new Date().toISOString();
