/**
 * @file       tx.mjs
 * @brief      SQLite 同步事务统一引擎（BEGIN IMMEDIATE / DEFERRED / SAVEPOINT / afterCommit）。
 * @note       仅依赖 ../store.mjs；内部状态采用惰性初始化避免循环导入下的 TDZ 问题。
 */

import { db } from '../store.mjs';

var txState;

function getTxState() {
  if (!txState) {
    txState = {
      frameStack: [],
      spSeq: 0,
    };
  }
  return txState;
}

function isThenable(value) {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function'
  );
}

function suppressUnhandledRejection(promiseLike) {
  try {
    promiseLike.then(undefined, () => {});
  } catch {
    // 忽略异常自定义 thenable 的附加失败，确保始终抛出同步事务 TypeError
  }
}

function safeRollbackRoot() {
  if (!db.isTransaction) return;
  try {
    db.exec('ROLLBACK');
  } catch (rbErr) {
    const msg = String(rbErr?.message || rbErr || '');
    if (!/no transaction is active/i.test(msg)) {
      console.error('[tx] rollback error:', msg);
    }
  }
}

function safeRollbackSavepoint(spName) {
  if (!db.isTransaction) return;
  try {
    db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
    db.exec(`RELEASE SAVEPOINT ${spName}`);
  } catch (rbErr) {
    const msg = String(rbErr?.message || rbErr || '');
    if (!/no transaction is active/i.test(msg)) {
      console.error('[tx] savepoint rollback error:', msg);
    }
  }
}

function resolveBeginSql(mode) {
  if (mode === 'immediate') return 'BEGIN IMMEDIATE';
  if (mode === 'deferred') return 'BEGIN';
  if (mode === 'exclusive') return 'BEGIN EXCLUSIVE';
  throw new TypeError(`[tx] invalid transaction mode: ${String(mode)}`);
}

function runCommittedHooks(hooks) {
  for (const entry of hooks) {
    try {
      entry.fn();
    } catch (hookErr) {
      console.error('[tx] afterCommit hook failed:', hookErr);
    }
  }
}

/**
 * @brief      在 SQLite 同步事务（或嵌套保存点）内执行同步回调。
 * @param      work       同步事务逻辑回调（严禁返回 Promise/thenable）
 * @param      options    { mode: 'immediate'|'deferred'|'exclusive', savepoint: boolean }
 */
export function runTx(work, { mode = 'immediate', savepoint = false } = {}) {
  if (typeof work !== 'function') {
    throw new TypeError('[tx] transaction callback must be a function');
  }
  const beginSql = resolveBeginSql(mode);
  const state = getTxState();

  if (db.isTransaction) {
    if (!savepoint) {
      const result = work();
      if (isThenable(result)) {
        suppressUnhandledRejection(result);
        if (state.frameStack.length === 0) {
          safeRollbackRoot();
        }
        throw new TypeError('[tx] transaction callback must be synchronous');
      }
      return result;
    }

    const spName = `gp_sp_${++state.spSeq}`;
    const frame = {
      kind: 'savepoint',
      spName,
      hooks: [],
      hookKeys: new Set(),
    };
    db.exec(`SAVEPOINT ${spName}`);
    state.frameStack.push(frame);
    let released = false;
    let orphanHooks = null;
    try {
      const result = work();
      if (isThenable(result)) {
        suppressUnhandledRejection(result);
        throw new TypeError('[tx] transaction callback must be synchronous');
      }
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      released = true;
      return result;
    } catch (error) {
      safeRollbackSavepoint(spName);
      throw error;
    } finally {
      state.frameStack.pop();
      if (released && frame.hooks.length > 0) {
        const parent = state.frameStack[state.frameStack.length - 1];
        if (parent) {
          for (const entry of frame.hooks) {
            if (entry.key !== null) {
              if (parent.hookKeys.has(entry.key)) continue;
              parent.hookKeys.add(entry.key);
            }
            parent.hooks.push(entry);
          }
        } else if (!db.isTransaction) {
          orphanHooks = frame.hooks;
        }
      }
      if (orphanHooks) {
        runCommittedHooks(orphanHooks);
      }
    }
  }

  const rootFrame = {
    kind: 'root',
    spName: null,
    hooks: [],
    hookKeys: new Set(),
  };
  db.exec(beginSql);
  state.frameStack.push(rootFrame);
  let committed = false;
  let result;
  try {
    result = work();
    if (isThenable(result)) {
      suppressUnhandledRejection(result);
      throw new TypeError('[tx] transaction callback must be synchronous');
    }
    db.exec('COMMIT');
    committed = true;
  } catch (error) {
    safeRollbackRoot();
    throw error;
  } finally {
    state.frameStack.pop();
  }

  if (committed && rootFrame.hooks.length > 0) {
    runCommittedHooks(rootFrame.hooks);
  }
  return result;
}

/**
 * @brief      开启只读/延迟锁快照事务（BEGIN DEFERRED）。
 */
export function runReadTx(work) {
  return runTx(work, { mode: 'deferred' });
}

/**
 * @brief      在当前事务内开启嵌套 SAVEPOINT 局部可回滚子事务；若当前无事务则自动升级为根写事务。
 */
export function withSavepoint(work) {
  return runTx(work, { savepoint: true });
}

/**
 * @brief      注册最外层事务 COMMIT 成功后按 FIFO 执行的副作用钩子；事务外调用则立即安全执行。
 */
export function afterCommit(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('[tx] afterCommit hook must be a function');
  }
  const state = getTxState();
  const current = state.frameStack[state.frameStack.length - 1];
  if (!current) {
    try {
      fn();
    } catch (err) {
      console.error('[tx] afterCommit hook failed:', err);
    }
    return;
  }
  current.hooks.push({ key: null, fn });
}

/**
 * @brief      同一最外层事务内按 key 去重注册 COMMIT 后副作用钩子（如唤醒异步投递队列）。
 */
export function afterCommitOnce(key, fn) {
  if ((typeof key !== 'string' || !key) && typeof key !== 'symbol') {
    throw new TypeError('[tx] afterCommitOnce key must be a non-empty string or symbol');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('[tx] afterCommit hook must be a function');
  }
  const state = getTxState();
  const current = state.frameStack[state.frameStack.length - 1];
  if (!current) {
    try {
      fn();
    } catch (err) {
      console.error('[tx] afterCommit hook failed:', err);
    }
    return;
  }
  if (current.hookKeys.has(key)) return;
  current.hookKeys.add(key);
  current.hooks.push({ key, fn });
}

/**
 * @brief      判断底层 SQLite 连接当前是否处于活跃事务中。
 */
export function isInTransaction() {
  return Boolean(db.isTransaction);
}
