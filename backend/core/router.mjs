/**
 * @file       router.mjs
 * @brief      零业务依赖声明式 HTTP 路由器：staticRoutes O(1) 严格优先于 dynamicRoutes 参数匹配。
 */

const PARAM_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function normalizePrefix(prefix) {
  if (!prefix) return '';
  const trimmed = String(prefix).trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function normalizePattern(pattern) {
  if (typeof pattern !== 'string') {
    throw new TypeError(`[router] route pattern must be a string, got ${typeof pattern}`);
  }
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function escapeRegexLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readBalancedParens(source, openParenIdx) {
  let depth = 0;
  let escaped = false;
  let inCharClass = false;
  for (let i = openParenIdx; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) continue;
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return { content: source.slice(openParenIdx + 1, i), endIdx: i };
      }
    }
  }
  throw new SyntaxError(`[router] unbalanced parentheses in route pattern: ${source}`);
}

function compileRoutePattern(normPattern) {
  if (!normPattern.includes(':') && !normPattern.includes('*')) {
    return { isStatic: true, pattern: normPattern };
  }

  const paramNames = [];
  const seenParams = new Set();
  let regexSource = '^';
  let cursor = 0;
  let wildcardCount = 0;

  while (cursor < normPattern.length) {
    const ch = normPattern[cursor];
    if (ch === ':') {
      let nameEnd = cursor + 1;
      while (nameEnd < normPattern.length && /[A-Za-z0-9_$]/.test(normPattern[nameEnd])) {
        nameEnd++;
      }
      const paramName = normPattern.slice(cursor + 1, nameEnd);
      if (!PARAM_NAME_RE.test(paramName)) {
        throw new SyntaxError(
          `[router] invalid parameter name near index ${cursor} in pattern: ${normPattern}`,
        );
      }
      if (seenParams.has(paramName)) {
        throw new SyntaxError(
          `[router] duplicate parameter ":${paramName}" in pattern: ${normPattern}`,
        );
      }
      seenParams.add(paramName);
      paramNames.push(paramName);

      let constraint = '[^/]+';
      let nextIdx = nameEnd;
      if (normPattern[nextIdx] === '(') {
        const { content, endIdx } = readBalancedParens(normPattern, nextIdx);
        if (!content) {
          throw new SyntaxError(
            `[router] empty regex constraint for ":${paramName}" in pattern: ${normPattern}`,
          );
        }
        constraint = content;
        nextIdx = endIdx + 1;
      } else if (normPattern[nextIdx] === '*') {
        constraint = '.+';
        nextIdx += 1;
      }

      regexSource += `(?<${paramName}>${constraint})`;
      cursor = nextIdx;
      continue;
    }

    if (ch === '*') {
      const wildcardName = wildcardCount === 0 ? 'wildcard' : `wildcard${wildcardCount}`;
      wildcardCount++;
      if (!seenParams.has(wildcardName)) {
        seenParams.add(wildcardName);
        paramNames.push(wildcardName);
      }
      regexSource += `(?<${wildcardName}>.*)`;
      cursor++;
      continue;
    }

    let litEnd = cursor + 1;
    while (litEnd < normPattern.length && normPattern[litEnd] !== ':' && normPattern[litEnd] !== '*') {
      litEnd++;
    }
    regexSource += escapeRegexLiteral(normPattern.slice(cursor, litEnd));
    cursor = litEnd;
  }

  regexSource += '$';
  const regex = new RegExp(regexSource);
  return {
    isStatic: false,
    pattern: normPattern,
    regex,
    paramNames,
  };
}

function normalizeMethods(methods) {
  const list = Array.isArray(methods) ? methods : [methods];
  if (!list.length) {
    throw new TypeError('[router] at least one HTTP method is required');
  }
  return list.map((m) => {
    if (typeof m !== 'string' || !m.trim()) {
      throw new TypeError(`[router] invalid HTTP method: ${String(m)}`);
    }
    return m.trim().toUpperCase();
  });
}

/**
 * @brief      创建声明式静态优先 HTTP 路由器。
 * @param      options.prefix            可选路由前缀（如 '/api/exams'）
 * @param      options.methodNotAllowed  路径命中但方法不匹配时的策略：默认 false 返回 false；true 抛 405；或传自定义处理函数
 */
export function createRouter({ prefix = '', methodNotAllowed = false } = {}) {
  const cleanPrefix = normalizePrefix(prefix);
  const staticRoutes = new Map();
  const dynamicRoutes = [];
  const dynamicByPattern = new Map();

  function register(methods, pattern, handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('[router] route handler must be a function');
    }
    const methodList = normalizeMethods(methods);
    const normPattern = normalizePattern(pattern);
    const compiled = compileRoutePattern(normPattern);

    if (compiled.isStatic) {
      let methodMap = staticRoutes.get(normPattern);
      if (!methodMap) {
        methodMap = new Map();
        staticRoutes.set(normPattern, methodMap);
      }
      for (const method of methodList) {
        methodMap.set(method, handler);
      }
    } else {
      let entry = dynamicByPattern.get(normPattern);
      if (!entry) {
        entry = {
          pattern: normPattern,
          regex: compiled.regex,
          paramNames: compiled.paramNames,
          methods: new Map(),
        };
        dynamicByPattern.set(normPattern, entry);
        dynamicRoutes.push(entry);
      }
      for (const method of methodList) {
        entry.methods.set(method, handler);
      }
    }
    return router;
  }

  function resolveSubPath(pathname) {
    const rawPath = typeof pathname === 'string' && pathname ? pathname : '/';
    if (!cleanPrefix) {
      return rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    }
    if (rawPath === cleanPrefix || rawPath === `${cleanPrefix}/`) {
      return '/';
    }
    if (rawPath.startsWith(`${cleanPrefix}/`)) {
      return rawPath.slice(cleanPrefix.length);
    }
    return null;
  }

  async function dispatch(req, res, pathname, ctx) {
    const subPath = resolveSubPath(pathname ?? req?.url?.split('?')[0] ?? '/');
    if (subPath === null) return false;

    const method = String(req?.method || 'GET').toUpperCase();
    const allowedSet = methodNotAllowed ? new Set() : null;
    let pathMatched = false;

    // 1. O(1) 静态精确表严格优先于一切动态参数路由
    const staticMethods = staticRoutes.get(subPath);
    if (staticMethods) {
      const staticHandler = staticMethods.get(method);
      if (staticHandler) {
        await staticHandler(req, res, {}, ctx);
        return true;
      }
      pathMatched = true;
      if (allowedSet) {
        for (const m of staticMethods.keys()) allowedSet.add(m);
      }
    }

    // 2. 动态参数路由按注册顺序匹配
    for (const entry of dynamicRoutes) {
      const match = entry.regex.exec(subPath);
      if (!match) continue;

      const handler = entry.methods.get(method);
      if (!handler) {
        pathMatched = true;
        if (allowedSet) {
          for (const m of entry.methods.keys()) allowedSet.add(m);
        }
        continue;
      }

      const routeParams = Object.create(null);
      const groups = match.groups || {};
      let decodeFailed = false;
      for (const name of entry.paramNames) {
        const rawVal = groups[name];
        if (rawVal === undefined) continue;
        try {
          routeParams[name] = decodeURIComponent(rawVal);
        } catch {
          decodeFailed = true;
          break;
        }
      }
      if (decodeFailed) continue;

      await handler(req, res, routeParams, ctx);
      return true;
    }

    if (pathMatched && methodNotAllowed) {
      const allowedMethods = [...(allowedSet || [])];
      if (allowedMethods.length && typeof res?.setHeader === 'function') {
        res.setHeader('Allow', allowedMethods.join(', '));
      }
      if (typeof methodNotAllowed === 'function') {
        await methodNotAllowed(req, res, allowedMethods, ctx);
        return true;
      }
      const err = new Error('不支持此请求方法。');
      err.status = 405;
      err.allowedMethods = allowedMethods;
      throw err;
    }

    return false;
  }

  const router = {
    get: (pattern, handler) => register('GET', pattern, handler),
    post: (pattern, handler) => register('POST', pattern, handler),
    put: (pattern, handler) => register('PUT', pattern, handler),
    patch: (pattern, handler) => register('PATCH', pattern, handler),
    delete: (pattern, handler) => register('DELETE', pattern, handler),
    head: (pattern, handler) => register('HEAD', pattern, handler),
    on: (methods, pattern, handler) => register(methods, pattern, handler),
    dispatch,
  };

  return router;
}
