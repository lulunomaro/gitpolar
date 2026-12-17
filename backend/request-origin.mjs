import { AsyncLocalStorage } from 'node:async_hooks';
import { origin, originAliases } from './config.mjs';

const context = new AsyncLocalStorage();
const configured = [origin, ...originAliases];
const origins = new Set(configured.map(value => value.origin));
const httpHosts = new Set(configured.filter(value => value.protocol === 'http:').map(value => value.hostname));

export function requestOrigin() { return context.getStore() || origin; }
export function isApplicationOrigin(value) { return origins.has(value); }
export function sharesHttpHostname(value = requestOrigin()) { return httpHosts.has(value.hostname); }

function isLoopbackProxy(req) {
  const addr = String(req.socket?.remoteAddress || '');
  return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function requestProtocol(req) {
  if (isLoopbackProxy(req)) {
    const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (forwarded === 'http' || forwarded === 'https') return forwarded + ':';
  }
  const headerOrigin = req.headers.origin;
  if (typeof headerOrigin === 'string') {
    if (headerOrigin.startsWith('https://')) return 'https:';
    if (headerOrigin.startsWith('http://')) return 'http:';
  }
  return '';
}

// Only configured hosts select a public URL; forwarded headers never add origins.
export function withRequestOrigin(req, callback) {
  const host = String(req.headers.host || '').toLowerCase();
  const matches = configured.filter(value => value.host === host);
  let selected = matches[0] || origin;
  if (matches.length > 1) {
    const protocol = requestProtocol(req);
    if (protocol) selected = matches.find(value => value.protocol === protocol) || selected;
  }
  return context.run(selected, callback);
}
