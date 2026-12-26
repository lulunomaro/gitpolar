import { AsyncLocalStorage } from 'node:async_hooks';
import { BlockList, isIP } from 'node:net';
import { origin, originAliases, trustedProxyIps } from './config.mjs';

const context = new AsyncLocalStorage();
const configured = [origin, ...originAliases];
const origins = new Set(configured.map(value => value.origin));
const httpHosts = new Set(configured.filter(value => value.protocol === 'http:').map(value => value.hostname));

export function normalizeClientIp(raw) {
  if (raw == null) return '';
  let candidate = String(raw).trim();
  if (!candidate) return '';
  // Strip optional surrounding quotes (RFC 7239 / custom proxy headers)
  if (
    (candidate.startsWith('"') && candidate.endsWith('"'))
    || (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }
  // Handle bracketed IPv6 with optional port: [2001:db8::1]:443 or [::1]
  if (candidate.startsWith('[')) {
    const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(candidate);
    if (!bracketed) return '';
    if (bracketed[2] !== undefined) {
      const port = Number(bracketed[2]);
      if (!Number.isInteger(port) || port > 65535) return '';
    }
    candidate = bracketed[1];
  } else {
    // Handle IPv4 with port: 203.0.113.5:54321
    const ipv4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(candidate);
    if (ipv4Port) {
      const port = Number(ipv4Port[2]);
      if (!Number.isInteger(port) || port > 65535) return '';
      candidate = ipv4Port[1];
    }
  }
  // Strip IPv6 zone identifier (e.g. fe80::1%eth0)
  const zoneIdx = candidate.indexOf('%');
  if (zoneIdx > 0) candidate = candidate.slice(0, zoneIdx);

  const version = isIP(candidate);
  if (version === 4) return candidate;
  if (version !== 6) return '';

  // RFC 5952 IPv6 canonicalization via WHATWG URL parser
  let canonical;
  try {
    canonical = new URL(`http://[${candidate}]/`).hostname.slice(1, -1);
  } catch {
    return '';
  }

  // Normalize IPv4-mapped IPv6 addresses (::ffff:127.0.0.1 / ::ffff:7f00:1 -> 127.0.0.1)
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  if (canonical.startsWith('::ffff:')) {
    const mapped = canonical.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return isIP(canonical) === 6 ? canonical : '';
}

function addTrustedProxyEntry(list, rawEntry) {
  const entry = String(rawEntry ?? '').trim();
  if (!entry) return;
  const slashIdx = entry.indexOf('/');
  if (slashIdx !== -1) {
    const networkRaw = entry.slice(0, slashIdx).trim();
    const prefixRaw = entry.slice(slashIdx + 1).trim();
    if (!/^\d{1,3}$/.test(prefixRaw)) return;
    const prefix = Number(prefixRaw);
    const network = normalizeClientIp(networkRaw);
    const version = isIP(network);
    if (version === 4 && prefix >= 0 && prefix <= 32) {
      list.addSubnet(network, prefix, 'ipv4');
    } else if (version === 6 && prefix >= 0 && prefix <= 128) {
      list.addSubnet(network, prefix, 'ipv6');
    }
    return;
  }
  const ip = normalizeClientIp(entry);
  const version = isIP(ip);
  if (version === 4) {
    list.addAddress(ip, 'ipv4');
  } else if (version === 6) {
    list.addAddress(ip, 'ipv6');
  }
}

const TRUSTED_PROXY_LIST = new BlockList();
TRUSTED_PROXY_LIST.addAddress('127.0.0.1', 'ipv4');
TRUSTED_PROXY_LIST.addAddress('::1', 'ipv6');
for (const entry of trustedProxyIps) {
  addTrustedProxyEntry(TRUSTED_PROXY_LIST, entry);
}

function isTrustedProxyAddress(normalizedIp) {
  if (!normalizedIp) return false;
  const version = isIP(normalizedIp);
  if (version === 4) return TRUSTED_PROXY_LIST.check(normalizedIp, 'ipv4');
  if (version === 6) return TRUSTED_PROXY_LIST.check(normalizedIp, 'ipv6');
  return false;
}

export function isTrustedProxy(req) {
  const remote = normalizeClientIp(req?.socket?.remoteAddress);
  return isTrustedProxyAddress(remote);
}

/**
 * 解析客户端真实 IP（供限流与安全审计统一调用）。
 * 安全约束：
 * 1. 非可信反代直连时忽略全部转发头，防止外网或局域网直连客户端伪造 X-Forwarded-For / CF-Connecting-IP 绕过限流；
 * 2. 经本机回环反代（Nginx / frpc / cloudflared）或显式 TRUSTED_PROXY_IPS 进入时：
 *    - 优先自右向左扫描 X-Forwarded-For 取首个非可信反代的合法 IP（Nginx 使用 $proxy_add_x_forwarded_for 追加真实对端，
 *      右向左扫描同时抵御客户端伪造左侧 XFF 与局域网直连 Nginx 时伪造 CF-Connecting-IP）；
 *    - 其次回退 X-Real-IP（非可信反代合法 IP）；
 *    - 再次回退 CF-Connecting-IP（仅当无更近非回环 XFF/X-Real-IP 时，适配 cloudflared 直连场景）；
 *    - 均不存在时回退标准化的 socket.remoteAddress。
 */
export function resolveClientIp(req) {
  const remote = normalizeClientIp(req?.socket?.remoteAddress);
  if (!remote) return 'unknown';
  if (!isTrustedProxyAddress(remote)) return remote;

  const headers = req?.headers || {};
  const rawXff = headers['x-forwarded-for'];
  if (rawXff !== undefined) {
    const combined = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff);
    const parts = combined.split(',');
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const ip = normalizeClientIp(parts[i]);
      if (ip && !isTrustedProxyAddress(ip)) return ip;
    }
  }

  const rawRealIp = headers['x-real-ip'];
  if (rawRealIp !== undefined) {
    const candidate = Array.isArray(rawRealIp) ? rawRealIp[0] : rawRealIp;
    const ip = normalizeClientIp(candidate);
    if (ip && !isTrustedProxyAddress(ip)) return ip;
  }

  const rawCfIp = headers['cf-connecting-ip'];
  if (rawCfIp !== undefined) {
    const candidate = Array.isArray(rawCfIp) ? rawCfIp[0] : rawCfIp;
    const ip = normalizeClientIp(candidate);
    if (ip && !isTrustedProxyAddress(ip)) return ip;
  }

  return remote;
}

export function requestOrigin() { return context.getStore() || origin; }
export function isApplicationOrigin(value) { return origins.has(value); }
export function sharesHttpHostname(value = requestOrigin()) { return httpHosts.has(value.hostname); }

function isLoopbackProxy(req) {
  const addr = String(req.socket?.remoteAddress || '');
  if (!addr) return true;
  return isTrustedProxyAddress(normalizeClientIp(addr));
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
  const host = String(req?.headers?.host || '').trim().toLowerCase();
  let matches = configured.filter(value => value.host === host);
  if (matches.length === 0) {
    if (host.endsWith(':80')) {
      const stripped = host.slice(0, -3);
      matches = configured.filter(value => value.protocol === 'http:' && value.host === stripped);
    } else if (host.endsWith(':443')) {
      const stripped = host.slice(0, -4);
      matches = configured.filter(value => value.protocol === 'https:' && value.host === stripped);
    }
  }
  let selected = matches[0] || origin;
  if (matches.length > 1) {
    const protocol = requestProtocol(req);
    if (protocol) selected = matches.find(value => value.protocol === protocol) || selected;
  }
  return context.run(selected, callback);
}
