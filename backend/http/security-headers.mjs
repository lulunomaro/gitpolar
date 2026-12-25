import { HttpError } from '../auth.mjs';

export const DEFAULT_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const OFFICE_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const EXAMS_FIRMWARE_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const HOMEWORK_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const STRICT_PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const SERIAL_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const SERIAL_OFFLINE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const PROCUREMENT_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
// Emscripten's binding glue uses Function; its policy is scoped to the CAD worker.
const CAD_WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'self'";

export const PAGE_CSP_RULES = [
  { paths: ['/office', '/office/', '/office/index.html'], csp: OFFICE_CSP },
  { paths: ['/exams', '/exams/', '/exams/index.html'], csp: EXAMS_FIRMWARE_CSP },
  { paths: ['/firmware', '/firmware/', '/firmware/index.html'], csp: EXAMS_FIRMWARE_CSP },
  { paths: ['/homework', '/homework/', '/homework/index.html'], csp: HOMEWORK_CSP },
  { paths: ['/dev-issues', '/dev-issues/', '/dev-issues/index.html'], csp: STRICT_PAGE_CSP },
  { paths: ['/collab-docs', '/collab-docs/', '/collab-docs/index.html'], csp: STRICT_PAGE_CSP },
  { paths: ['/serial', '/serial/', '/serial/index.html'], csp: SERIAL_CSP },
  { paths: ['/serial/offline.html'], csp: SERIAL_OFFLINE_CSP },
  { paths: ['/procurement', '/procurement/', '/procurement/index.html'], csp: PROCUREMENT_CSP },
  { paths: ['/albums', '/albums/'], csp: STRICT_PAGE_CSP },
  { paths: ['/warehouse', '/warehouse/', '/warehouse/index.html'], csp: STRICT_PAGE_CSP },
  { paths: ['/notifications', '/notifications/', '/notifications/index.html'], csp: STRICT_PAGE_CSP },
  { paths: ['/app', '/app/', '/app/index.html'], csp: STRICT_PAGE_CSP },
  { paths: ['/cad-worker.js'], csp: CAD_WORKER_CSP },
];

const ROUTE_CSP_MAP = new Map(
  PAGE_CSP_RULES.flatMap(rule => rule.paths.map(path => [path, rule.csp]))
);

export function applyBaseSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', DEFAULT_CSP);
}

export function applyRouteCsp(res, pathname) {
  const csp = ROUTE_CSP_MAP.get(pathname);
  if (csp) res.setHeader('Content-Security-Policy', csp);
}

export function normalizeRequestUrl(req, origin, res = null) {
  const rawReqUrl = String(req.url || '/');
  const rawPathPart = rawReqUrl.split(/[?#]/, 1)[0];
  if (!rawReqUrl.startsWith('/') || /\\/.test(rawPathPart)) {
    throw new HttpError(400, '请求地址无效。');
  }
  const safeReqUrl = rawReqUrl.replace(/^\/{2,}/, '/');
  let url;
  try {
    url = new URL(safeReqUrl, origin);
  } catch {
    throw new HttpError(400, '请求地址无效。');
  }
  if (url.origin !== origin.origin) {
    throw new HttpError(400, '请求地址无效。');
  }
  const collapsedPathname = url.pathname.replace(/\/{2,}/g, '/');
  if ((req.method === 'GET' || req.method === 'HEAD') && (rawReqUrl !== safeReqUrl || collapsedPathname !== url.pathname)) {
    const location = collapsedPathname + url.search;
    if (res) res.writeHead(308, { Location: location }).end();
    return { redirected: true, location, url, path: null };
  }
  let path;
  try {
    path = decodeURIComponent(collapsedPathname);
  } catch {
    throw new HttpError(400, '请求路径编码无效。');
  }
  return { redirected: false, location: null, url, path };
}

export function handleHealthCors(req, res, origin, originAliases = [], pathname = '/api/health') {
  if (pathname !== '/api/health' || (req.method !== 'GET' && req.method !== 'OPTIONS')) {
    return false;
  }
  const reqOrigin = req.headers.origin;
  if (reqOrigin && [origin, ...originAliases].some(entry => entry.origin === reqOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return true;
  }
  return false;
}
