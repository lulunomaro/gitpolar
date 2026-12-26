/**
 * @file       rate-limit.mjs
 * @brief      零业务依赖的有界滑动窗口限流器（供 MCP 引擎、公司代理登录与学习队员登录共享）。
 * @note       位于 Layer 0 纯内核原语层，无任何项目内依赖，避免与 auth.mjs / agency.mjs / bit-learner.mjs 产生环。
 */

/**
 * 有界滑动窗口限流器。
 * 内存上限严格受 `maxKeys * maxHits` 约束：
 * - 单键时间戳队列最多保留最近 `maxHits` 条有效记录；
 * - 键总数达到 `maxKeys` 时先驱逐已过期空桶，仍满则按 LRU 淘汰最久未活跃的键；
 * - 后台可选挂载 `.unref()` 定时器周期性清理静默过期键。
 */
export class BoundedSlidingWindowLimiter {
  #windowMs;
  #maxHits;
  #maxKeys;
  #buckets = new Map();
  #timer = null;

  constructor({ windowMs, maxHits, maxKeys = 4096, sweepIntervalMs = 60_000 } = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new TypeError('[rate-limit] windowMs must be a positive finite number');
    }
    if (!Number.isInteger(maxHits) || maxHits < 1) {
      throw new TypeError('[rate-limit] maxHits must be a positive integer');
    }
    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new TypeError('[rate-limit] maxKeys must be a positive integer');
    }
    this.#windowMs = windowMs;
    this.#maxHits = maxHits;
    this.#maxKeys = maxKeys;

    if (Number.isFinite(sweepIntervalMs) && sweepIntervalMs > 0) {
      this.#timer = setInterval(() => this.prune(), sweepIntervalMs);
      this.#timer.unref?.();
    }
  }

  get size() {
    return this.#buckets.size;
  }

  get windowMs() {
    return this.#windowMs;
  }

  get maxHits() {
    return this.#maxHits;
  }

  get maxKeys() {
    return this.#maxKeys;
  }

  #readActiveBucket(key, nowMs) {
    const existing = this.#buckets.get(key);
    if (!existing) return null;
    const cutoff = nowMs - this.#windowMs;
    const active = existing.filter((ts) => ts > cutoff);
    if (!active.length) {
      this.#buckets.delete(key);
      return null;
    }
    if (active.length !== existing.length) {
      this.#buckets.set(key, active);
    }
    return active;
  }

  #ensureCapacityForNewKey(nowMs) {
    if (this.#buckets.size < this.#maxKeys) return;
    this.prune(nowMs);
    while (this.#buckets.size >= this.#maxKeys) {
      const oldestKey = this.#buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.#buckets.delete(oldestKey);
    }
  }

  #touchBucket(key, values) {
    this.#buckets.delete(key);
    this.#buckets.set(key, values);
  }

  /**
   * 仅检查配额是否可用，不计入命中（用于鉴权前按 IP 拦截高频失败探测）。
   */
  check(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    const values = this.#readActiveBucket(key, nowMs);
    if (values && values.length >= this.#maxHits) {
      const retryAfter = Math.max(1, Math.ceil((values[0] + this.#windowMs - nowMs) / 1000));
      return { allowed: false, retryAfter };
    }
    return { allowed: true, retryAfter: 0 };
  }

  /**
   * 记录一次命中并刷新 LRU 顺序（用于鉴权失败后按 IP 记账）。
   */
  record(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    let values = this.#readActiveBucket(key, nowMs);
    if (!values) {
      this.#ensureCapacityForNewKey(nowMs);
      values = [];
    }
    values.push(nowMs);
    if (values.length > this.#maxHits) {
      values.splice(0, values.length - this.#maxHits);
    }
    this.#touchBucket(key, values);
  }

  /**
   * 原子检查并消费一次配额（用于有效 MCP 令牌的调用速率限制）。
   */
  consume(rawKey, nowMs = Date.now()) {
    const key = String(rawKey ?? '');
    let values = this.#readActiveBucket(key, nowMs);
    if (values && values.length >= this.#maxHits) {
      this.#touchBucket(key, values);
      const retryAfter = Math.max(1, Math.ceil((values[0] + this.#windowMs - nowMs) / 1000));
      return { allowed: false, retryAfter };
    }
    if (!values) {
      this.#ensureCapacityForNewKey(nowMs);
      values = [];
    }
    values.push(nowMs);
    this.#touchBucket(key, values);
    return { allowed: true, retryAfter: 0 };
  }

  /**
   * 显式清除某个键的计数桶（如账号密码登录成功后清空 pair 失败计数）。
   */
  delete(rawKey) {
    return this.#buckets.delete(String(rawKey ?? ''));
  }

  /**
   * 扫描并清理所有过期时间桶，保持剩余活跃键原有的 LRU 相对顺序。
   */
  prune(nowMs = Date.now()) {
    const cutoff = nowMs - this.#windowMs;
    let removed = 0;
    for (const [key, values] of this.#buckets) {
      const active = values.filter((ts) => ts > cutoff);
      if (!active.length) {
        this.#buckets.delete(key);
        removed += 1;
      } else if (active.length !== values.length) {
        this.#buckets.set(key, active);
      }
    }
    return removed;
  }

  clear() {
    this.#buckets.clear();
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
