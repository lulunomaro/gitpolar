/**
 * @file       internal-call.mjs
 * @brief      MCP 内部能力调用网关：显式「路径 + HTTP 方法 + 载荷谓词」白名单隔离与纯零流直调 Service 分发器。
 * @note       1. 彻底取代旧版基于正则黑名单（FORBIDDEN_INTERNAL_PATTERNS）的脆弱拦截，默认拒绝一切未显式登记的路径与方法；
 *             2. 过渡期假 HTTP 流响应收集器与伪请求适配层已彻底退役，全程零假流、零 JSON 双重序列化；
 *             3. 所有调用先经显式白名单与账号隔离校验，再分发至已注册的直调 Service 并校验 maxResponseBytes，未注册直调服务的能力确定性返回 501。
 */

import { HttpError, fail } from '../auth.mjs';

export const DIRECT_PASS_THROUGH = Symbol('gitpolar.directServicePassThrough');

export const ALLOWED_FIRMWARE_STATION_JOB_KINDS = Object.freeze(
  new Set(['serial-open', 'serial-write', 'serial-close']),
);

function assertSafeFirmwareStationJob({ jsonBody, rawBody }) {
  let payload = jsonBody;
  if (payload === undefined && rawBody !== undefined && rawBody !== null) {
    try {
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  const kind = typeof payload?.kind === 'string' ? payload.kind : '';
  if (!ALLOWED_FIRMWARE_STATION_JOB_KINDS.has(kind)) {
    fail(403, '安全拦截：个人 MCP 已物理禁止远程固件烧录（flash）与未授权工位任务。');
  }
}

/**
 * 个人工作区 MCP（/mcp）默认显式白名单规则表。
 * 覆盖全部 16 个业务域的合法路径与 HTTP 方法，物理隔离：
 * - /api/admin*、/api/users*、/api/tokens*、/api/me/mcp-tokens*、/api/setup*、/api/login*、/api/logout*、/api/feishu-cli*
 * - /api/events*、/api/notifications/stream*、/api/serial/bridge*
 * - /api/tasks/roster*、/api/tasks/feishu-projects*
 * - /api/firmware/(initialize|teams|station)*、非 GET 的 /api/firmware/access、以及 /api/firmware/stations/:id/jobs 中的 flash 烧录任务
 */
export const DEFAULT_MCP_ALLOWED_ROUTES = Object.freeze([
  // 1. Tasks (/api/tasks — 显式仅放行根路径与数字编号，天然排除 /roster 与 /feishu-projects)
  { methods: ['GET', 'POST'], pattern: /^\/api\/tasks$/ },
  { methods: ['GET', 'POST', 'DELETE'], pattern: /^\/api\/tasks\/\d+$/ },

  // 2. Notifications, Direct Messages, Group Chats & Solitaires (排除 /api/notifications/stream)
  { methods: ['GET'], pattern: /^\/api\/notifications\/(?:summary|list|users|conversations)$/ },
  { methods: ['GET', 'PUT'], pattern: /^\/api\/notifications\/settings$/ },
  { methods: ['POST'], pattern: /^\/api\/notifications\/(?:read|dm|groups)$/ },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/notifications\/conversations\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/notifications\/conversations\/[^/]+\/(?:messages|read|members|leave|solitaires)$/ },
  { methods: ['DELETE'], pattern: /^\/api\/notifications\/conversations\/[^/]+\/members\/\d+$/ },
  { methods: ['PATCH'], pattern: /^\/api\/notifications\/solitaires\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/notifications\/solitaires\/[^/]+\/entries$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/notifications\/solitaires\/[^/]+\/entries\/\d+$/ },

  // 3. Warehouse (/api/warehouse)
  { methods: ['GET'], pattern: /^\/api\/warehouse$/ },
  { methods: ['POST'], pattern: /^\/api\/warehouse\/pending\/batch-receive$/ },

  // 4. Online Exams (/api/exams)
  { methods: ['GET', 'POST'], pattern: /^\/api\/exams$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/(?:import|papers)$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/papers\/import$/ },
  { methods: ['GET'], pattern: /^\/api\/exams\/(?:author-center|approval-center|grading-center|scores-center|grading-tasks)$/ },
  { methods: ['GET'], pattern: /^\/api\/exams\/grading-tasks\/[^/]+$/ },
  { methods: ['PUT'], pattern: /^\/api\/exams\/grading-tasks\/[^/]+\/grade$/ },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/exams\/papers\/(?!import$)[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/exams\/papers\/[^/]+\/export$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/papers\/[^/]+\/(?:publish|questions)$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/papers\/[^/]+\/questions\/reorder$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/exams\/papers\/[^/]+\/questions\/[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/exams\/attempts\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/attempts\/[^/]+\/(?:heartbeat|finish-written|submit)$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/attempts\/[^/]+\/code\/(?:compile|run|judge)$/ },
  { methods: ['PUT'], pattern: /^\/api\/exams\/attempts\/[^/]+\/answers\/[^/]+$/ },
  {
    methods: ['GET', 'PATCH', 'DELETE'],
    pattern: /^\/api\/exams\/(?!import$|papers$|attempts$|grading-tasks$|author-center$|approval-center$|grading-center$|scores-center$)[^/]+$/,
  },
  { methods: ['GET'], pattern: /^\/api\/exams\/[^/]+\/(?:export|attempts)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/exams\/[^/]+\/grading-assignments$/ },
  { methods: ['DELETE'], pattern: /^\/api\/exams\/[^/]+\/grading-assignments\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/[^/]+\/(?:save-as-paper|start|questions)$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/[^/]+\/questions\/reorder$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/exams\/[^/]+\/questions\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/[^/]+\/attempts\/approve-batch$/ },
  { methods: ['GET'], pattern: /^\/api\/exams\/[^/]+\/attempts\/[^/]+\/detail$/ },
  { methods: ['POST'], pattern: /^\/api\/exams\/[^/]+\/attempts\/[^/]+\/(?:approve|reset)$/ },
  { methods: ['PUT'], pattern: /^\/api\/exams\/[^/]+\/attempts\/[^/]+\/grade$/ },

  // 5. Homework (/api/homework)
  { methods: ['GET', 'POST'], pattern: /^\/api\/homework$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/import$/ },
  { methods: ['GET'], pattern: /^\/api\/homework\/(?:publish-center|approval-center|grading-center|stats-center|grading-tasks)$/ },
  { methods: ['GET'], pattern: /^\/api\/homework\/grading-tasks\/[^/]+$/ },
  { methods: ['PUT'], pattern: /^\/api\/homework\/grading-tasks\/[^/]+\/grade$/ },
  { methods: ['GET'], pattern: /^\/api\/homework\/submissions\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/submissions\/[^/]+\/(?:submit|withdraw)$/ },
  {
    methods: ['GET', 'PATCH', 'DELETE'],
    pattern: /^\/api\/homework\/(?!import$|publish-center$|approval-center$|grading-center$|stats-center$|grading-tasks$|submissions$)[^/]+$/,
  },
  { methods: ['GET'], pattern: /^\/api\/homework\/[^/]+\/(?:export|submissions)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/homework\/[^/]+\/grading-assignments$/ },
  { methods: ['DELETE'], pattern: /^\/api\/homework\/[^/]+\/grading-assignments\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/[^/]+\/(?:status|feishu-remind|duplicate|start|questions)$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/[^/]+\/questions\/reorder$/ },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/homework\/[^/]+\/questions\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/[^/]+\/submissions\/approve-batch$/ },
  { methods: ['GET'], pattern: /^\/api\/homework\/[^/]+\/submissions\/[^/]+\/detail$/ },
  { methods: ['POST'], pattern: /^\/api\/homework\/[^/]+\/submissions\/[^/]+\/approve$/ },
  { methods: ['PUT'], pattern: /^\/api\/homework\/[^/]+\/submissions\/[^/]+\/grade$/ },

  // 6. Issue Hub (/api/issue-hub)
  { methods: ['GET', 'POST'], pattern: /^\/api\/issue-hub$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/issue-hub\/site\/\d+$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/issue-hub\/repo\/[^/]+\/\d+$/ },

  // 7. Dev Issues (/api/dev-issues)
  { methods: ['GET', 'POST'], pattern: /^\/api\/dev-issues$/ },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/dev-issues\/\d+$/ },
  { methods: ['POST'], pattern: /^\/api\/dev-issues\/\d+\/actions$/ },

  // 8. Collab Docs (/api/collab-docs)
  { methods: ['GET', 'POST'], pattern: /^\/api\/collab-docs$/ },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/collab-docs\/\d+$/ },
  { methods: ['POST'], pattern: /^\/api\/collab-docs\/\d+\/actions$/ },

  // 9. Hosted Business Git Repositories, Inbox, Pulls & Albums
  { methods: ['GET'], pattern: /^\/api\/(?:inbox|pulls|albums)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/repos$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/repos\/[^/]+$/ },
  { methods: ['GET', 'POST', 'DELETE'], pattern: /^\/api\/repos\/[^/]+\/branches$/ },
  { methods: ['GET'], pattern: /^\/api\/repos\/[^/]+\/(?:tree|browse|history|compare|album)$/ },
  { methods: ['GET'], pattern: /^\/api\/repos\/[^/]+\/album\/stars$/ },
  { methods: ['PUT', 'DELETE'], pattern: /^\/api\/repos\/[^/]+\/album\/stars\/(?:activity|photo)\/[^/]+$/ },
  { methods: ['PUT'], pattern: /^\/api\/repos\/[^/]+\/file$/ },
  { methods: ['POST'], pattern: /^\/api\/repos\/[^/]+\/(?:forks|preferences)$/ },
  { methods: ['GET', 'POST'], pattern: /^\/api\/repos\/[^/]+\/(?:pulls|locks)$/ },
  { methods: ['GET'], pattern: /^\/api\/repos\/[^/]+\/pulls\/\d+$/ },
  { methods: ['POST'], pattern: /^\/api\/repos\/[^/]+\/pulls\/\d+\/(?:comment|approve|request_changes|merge|close|reopen)$/ },
  { methods: ['POST'], pattern: /^\/api\/repos\/[^/]+\/locks\/[^/]+\/unlock$/ },

  // 10. Firmware & Workstation Serial (物理排除 initialize/teams/station/pair，access 仅 GET，jobs 严禁 flash)
  { methods: ['GET'], pattern: /^\/api\/firmware$/ },
  { methods: ['GET'], pattern: /^\/api\/firmware\/(?:access|branches|files|file|history|compare|stations)$/ },
  { methods: ['POST'], pattern: /^\/api\/firmware\/commits$/ },
  { methods: ['GET'], pattern: /^\/api\/firmware\/stations\/(?!pair$)[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/firmware\/stations\/[^/]+\/samples$/ },
  {
    methods: ['POST'],
    pattern: /^\/api\/firmware\/stations\/[^/]+\/jobs$/,
    validate: assertSafeFirmwareStationJob,
  },

  // 11. Personal Workbench & Profile (物理排除 /api/me/mcp-tokens*)
  { methods: ['GET'], pattern: /^\/api\/workbench$/ },
  { methods: ['PUT'], pattern: /^\/api\/workbench\/files$/ },
  { methods: ['GET'], pattern: /^\/api\/workbench\/files\/[^/]+$/ },
  { methods: ['GET'], pattern: /^\/api\/profiles\/[^/]+$/ },
  { methods: ['PATCH'], pattern: /^\/api\/me\/profile$/ },
  { methods: ['GET', 'PUT'], pattern: /^\/api\/me\/auto-approvals$/ },
  { methods: ['POST'], pattern: /^\/api\/me\/auto-approvals\/apply-pending$/ },
]);

function normalizeMethodsSet(methods) {
  if (!methods) return null;
  if (typeof methods === 'string') {
    return methods === '*' ? null : new Set([methods.toUpperCase()]);
  }
  const arr = [...methods].map(m => String(m).toUpperCase()).filter(Boolean);
  if (!arr.length) {
    throw new TypeError('[internal-call] route rule methods cannot be empty');
  }
  if (arr.includes('*')) return null;
  return new Set(arr);
}

function compileMatcher(pattern) {
  if (pattern instanceof RegExp) {
    if (pattern.global || pattern.sticky) {
      throw new TypeError('[internal-call] route RegExp must not use global/sticky flags');
    }
    return pathname => pattern.exec(pathname);
  }
  if (typeof pattern === 'string' && pattern.startsWith('/')) {
    return pathname => (pathname === pattern ? [pathname] : null);
  }
  throw new TypeError(`[internal-call] invalid route pattern: ${String(pattern)}`);
}

function compileAllowedRouteRule(rule) {
  if (!rule || typeof rule !== 'object') {
    throw new TypeError('[internal-call] route rule must be an object');
  }
  const methods = normalizeMethodsSet(rule.methods);
  if (!methods) {
    throw new TypeError('[internal-call] allowedRoutes rule must explicitly declare HTTP methods');
  }
  const match = compileMatcher(rule.pattern);
  const validate = typeof rule.validate === 'function' ? rule.validate : null;
  return { methods, match, validate };
}

function normalizeDirectServiceEntry(...args) {
  let methods = null;
  let pattern;
  let prefix = '';
  let handler;

  if (args.length === 1 && args[0] && typeof args[0] === 'object') {
    ({ methods = null, pattern, prefix = '', handler } = args[0]);
  } else if (args.length === 2) {
    const [first, second] = args;
    handler = second;
    if (typeof first === 'string' || first instanceof RegExp) {
      pattern = first;
    } else if (first && typeof first === 'object') {
      methods = first.methods ?? null;
      pattern = first.pattern;
      prefix = first.prefix || '';
      if (typeof handler !== 'function') handler = first.handler;
    }
  } else if (args.length >= 3) {
    [methods, pattern, handler] = args;
  }

  if (typeof handler !== 'function') {
    throw new TypeError('[internal-call] registerDirectService requires a handler function');
  }

  const normalizedMethods = normalizeMethodsSet(methods);
  let match;
  if (pattern !== undefined) {
    match = compileMatcher(pattern);
  } else if (typeof prefix === 'string' && prefix.startsWith('/api/')) {
    const cleanPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    match = pathname => (pathname === cleanPrefix || pathname.startsWith(`${cleanPrefix}/`) ? [pathname] : null);
  } else {
    throw new TypeError('[internal-call] registerDirectService requires a pattern or /api/ prefix');
  }

  return { methods: normalizedMethods, match, handler };
}

const globalDirectServices = [];

/**
 * 注册全局直调 Service 处理器（绕过进程内 HTTP 伪造流与 JSON 双重序列化，仍严格受显式白名单约束）。
 * @returns {() => boolean} 取消注册回调
 */
export function registerDirectService(...args) {
  const entry = normalizeDirectServiceEntry(...args);
  globalDirectServices.push(entry);
  return () => {
    const idx = globalDirectServices.indexOf(entry);
    if (idx >= 0) {
      globalDirectServices.splice(idx, 1);
      return true;
    }
    return false;
  };
}

export function clearDirectServices() {
  globalDirectServices.length = 0;
}

function validatePathnameShape(pathname) {
  if (
    typeof pathname !== 'string'
    || !pathname.startsWith('/api/')
    || pathname.includes('..')
    || pathname.includes('\\')
    || pathname.includes('\0')
    || pathname.includes('?')
    || pathname.includes('#')
    || /\/\/+/.test(pathname)
    || /%2f|%5c|%00/i.test(pathname)
  ) {
    fail(403, '非法的内部 API 路径。');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    fail(403, '非法的内部 API 路径编码。');
  }
  if (
    decoded.includes('..')
    || decoded.includes('\\')
    || decoded.includes('\0')
    || decoded.includes('?')
    || decoded.includes('#')
    || /\/\/+/.test(decoded)
    || /%2f|%5c|%00/i.test(decoded)
  ) {
    fail(403, '非法的内部 API 路径。');
  }
}

function buildSearchParams(query) {
  const params = new URLSearchParams();
  if (!query || typeof query !== 'object') return params;
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') {
      params.set(k, String(v));
    }
  }
  return params;
}

function measureDirectResponseBytes(payload) {
  if (payload === undefined) return 0;
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
    return payload.byteLength;
  }
  if (typeof payload === 'string') {
    return Buffer.byteLength(payload, 'utf8');
  }
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    fail(500, '内部能力返回结果无法序列化。');
  }
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
}

function assertDirectResponseWithinLimit(payload, maxResponseBytes) {
  if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) return;
  const actualBytes = measureDirectResponseBytes(payload);
  if (actualBytes > maxResponseBytes) {
    const mib = Math.round((maxResponseBytes / (1024 * 1024)) * 10) / 10;
    const limitText = mib > 0 ? `${mib} MiB` : `${maxResponseBytes} B`;
    throw new HttpError(413, `目标资源体积超过 MCP 单次读取上限（${limitText}），请在网页端直接下载。`);
  }
}

/**
 * 创建带显式白名单隔离与直调 Service 通道的内部能力调用器。
 * 返回可调用函数 `invokeInternalApi(ctx, runtime, reqOptions)`，并挂载：
 * - `.invoke(ctx, runtime, reqOptions)`
 * - `.assertAllowed(reqOptions)`
 * - `.isAllowed(reqOptions)`
 * - `.registerDirectService(...)`
 * - `.clearDirectServices()`
 */
export function createInternalApiCaller({
  allowedRoutes = DEFAULT_MCP_ALLOWED_ROUTES,
  directServices = [],
  useGlobalServices = true,
  maxResponseBytes = 4 * 1024 * 1024,
} = {}) {
  if (!Array.isArray(allowedRoutes)) {
    throw new TypeError('[internal-call] allowedRoutes must be an array');
  }
  const compiledRoutes = allowedRoutes.map(compileAllowedRouteRule);
  const localDirectServices = directServices.map(entry => normalizeDirectServiceEntry(entry));

  function assertAllowed({ method = 'GET', pathname, query, jsonBody, rawBody, ctx } = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    validatePathnameShape(pathname);

    if (ctx?.user?.agency && !(pathname === '/api/procurement' || pathname.startsWith('/api/procurement/'))) {
      fail(403, '公司代理账号仅可访问采购工作区工具。');
    }

    let pathMatched = false;
    let matchedRule = null;
    for (const rule of compiledRoutes) {
      if (!rule.match(pathname)) continue;
      pathMatched = true;
      if (rule.methods.has(upperMethod)) {
        matchedRule = rule;
        break;
      }
    }

    if (!pathMatched) {
      fail(403, '安全拦截：个人 MCP 已物理隔离站点管理、账号职务分配与未列入白名单的内部接口。');
    }
    if (!matchedRule) {
      fail(403, `安全拦截：MCP 白名单禁止对路径 ${pathname} 执行 ${upperMethod} 操作。`);
    }
    if (matchedRule.validate) {
      matchedRule.validate({ method: upperMethod, pathname, query, jsonBody, rawBody, ctx });
    }
    return upperMethod;
  }

  function isAllowed(options = {}) {
    try {
      assertAllowed(options);
      return true;
    } catch {
      return false;
    }
  }

  function findDirectServices(upperMethod, pathname) {
    const candidates = useGlobalServices
      ? [...localDirectServices, ...globalDirectServices]
      : localDirectServices;
    const matches = [];
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const svc = candidates[i];
      if (svc.methods && !svc.methods.has(upperMethod)) continue;
      const execResult = svc.match(pathname);
      if (execResult) matches.push({ handler: svc.handler, execResult });
    }
    return matches;
  }

  async function invokeInternalApi(
    ctx,
    runtime,
    { method = 'GET', pathname, query = {}, jsonBody, rawBody, contentType, extraHeaders = {} } = {},
  ) {
    if (!ctx?.user) {
      fail(401, '内部能力调用缺少已验证的用户上下文。');
    }
    const upperMethod = assertAllowed({ method, pathname, query, jsonBody, rawBody, ctx });
    const params = buildSearchParams(query);

    const directMatches = findDirectServices(upperMethod, pathname);
    for (const direct of directMatches) {
      const out = await direct.handler({
        ctx,
        user: ctx.user,
        runtime,
        method: upperMethod,
        pathname,
        params,
        query: query || {},
        body: jsonBody !== undefined ? jsonBody : rawBody,
        jsonBody,
        rawBody,
        contentType,
        headers: extraHeaders || {},
        match: direct.execResult,
      });
      if (out !== DIRECT_PASS_THROUGH) {
        assertDirectResponseWithinLimit(out, maxResponseBytes);
        return out;
      }
    }

    fail(501, '目标内部能力未注册直调服务（假 HTTP 流兼容层已退役）。');
  }

  invokeInternalApi.invoke = invokeInternalApi;
  invokeInternalApi.assertAllowed = assertAllowed;
  invokeInternalApi.isAllowed = isAllowed;
  invokeInternalApi.registerDirectService = (...args) => {
    const entry = normalizeDirectServiceEntry(...args);
    localDirectServices.push(entry);
    return () => {
      const idx = localDirectServices.indexOf(entry);
      if (idx >= 0) {
        localDirectServices.splice(idx, 1);
        return true;
      }
      return false;
    };
  };
  invokeInternalApi.clearDirectServices = () => {
    localDirectServices.length = 0;
  };

  return invokeInternalApi;
}
