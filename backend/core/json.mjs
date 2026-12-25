/**
 * @file       json.mjs
 * @brief      带脏数据节流告警的安全 JSON 解析原语，杜绝静默吞掉损坏 JSON 的防御性编程。
 */

const MAX_WARNS_PER_CONTEXT = 5;
const PERIODIC_WARN_INTERVAL = 1000;
const MAX_TRACKED_CONTEXTS = 256;

const warnCountsByContext = new Map();

function bumpContextWarnCount(context) {
  const key = typeof context === 'string' && context.trim() ? context.trim() : 'json';
  const prev = warnCountsByContext.get(key) || 0;
  if (warnCountsByContext.has(key)) {
    warnCountsByContext.delete(key);
  } else if (warnCountsByContext.size >= MAX_TRACKED_CONTEXTS) {
    const oldestKey = warnCountsByContext.keys().next().value;
    if (oldestKey !== undefined) warnCountsByContext.delete(oldestKey);
  }
  const next = prev + 1;
  warnCountsByContext.set(key, next);
  return { key, count: next };
}

/**
 * @brief      解析可能为空或损坏的 JSON 文本：
 *             - 对 null / undefined / '' 正常空值直接返回 fallback（不告警）；
 *             - 对非空损坏 JSON 捕获 SyntaxError，按 context 节流输出 console.warn 并返回 fallback。
 */
export function safeJsonParse(raw, fallback, context = 'json') {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  let text = raw;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8');
    if (text === '') return fallback;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    const { key, count } = bumpContextWarnCount(context);
    if (count <= MAX_WARNS_PER_CONTEXT || count % PERIODIC_WARN_INTERVAL === 0) {
      const throttleNote =
        count === MAX_WARNS_PER_CONTEXT ? ' (throttling subsequent warnings)' : '';
      const rawLen = typeof text === 'string' ? text.length : -1;
      console.warn(
        `[json] invalid JSON in ${key} (#${count}${throttleNote}, len=${rawLen}): ${error.message}`,
      );
    }
    return fallback;
  }
}
