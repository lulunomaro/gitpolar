import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { root } from './config.mjs';

const releaseRoot = resolve(root, 'apps/android/releases');
const apkPattern = /^gitpolar-android-[A-Za-z0-9._-]+\.apk$/;

function methodAllowed(req, methods = ['GET', 'HEAD']) {
  return methods.includes(req.method);
}

function sendJson(req, res, value, status = 200) {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.byteLength,
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

async function readManifest() {
  const manifestPath = resolve(releaseRoot, 'latest.json');
  const info = await stat(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!Number.isInteger(manifest.versionCode) || manifest.versionCode < 1) throw new Error('发布清单版本号无效。');
  if (typeof manifest.apkFile !== 'string' || !apkPattern.test(manifest.apkFile)) throw new Error('发布清单 APK 文件名无效。');
  if (typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.sha256)) throw new Error('发布清单 SHA-256 无效。');
  return { manifest, mtimeMs: info.mtimeMs };
}

function publicBase(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const host = String(req.headers.host || 'work.polarbearplan.cn').trim();
  const hostname = host.replace(/^\[|\]$/g, '').split(':')[0].toLowerCase();
  const privateIp = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(hostname);
  const localHost = hostname === 'localhost' || host.endsWith(':4317');
  const sslip = hostname.endsWith('.sslip.io');
  const protocol = forwarded === 'https' ? 'https' : forwarded === 'http' ? 'http' : (privateIp || localHost || sslip ? 'http' : 'https');
  return `${protocol}://${host}`;
}

export async function handleAppReleaseRequest(req, res, path, runtimeBuild = '') {
  if (!methodAllowed(req)) {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return true;
  }
  if (path === '/api/app/android/latest') {
    const { manifest } = await readManifest();
    sendJson(req, res, {
      ...manifest,
      webBuild: runtimeBuild || process.env.GITPOLAR_WEB_BUILD || 'runtime',
      apkUrl: `${publicBase(req)}/api/app/android/download`,
    });
    return true;
  }
  if (path === '/api/app/android/download') {
    const { manifest } = await readManifest();
    return streamApk(req, res, manifest.apkFile);
  }
  const match = path.match(/^\/api\/app\/android\/releases\/([^/]+)$/);
  if (match) return streamApk(req, res, decodeURIComponent(match[1]));
  return false;
}

async function streamApk(req, res, filename) {
  if (!apkPattern.test(filename)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: '找不到发布包。' }));
    return true;
  }
  const filePath = resolve(releaseRoot, filename);
  if (basename(filePath) !== filename) {
    res.writeHead(404).end();
    return true;
  }
  let info;
  try { info = await stat(filePath); } catch { res.writeHead(404).end(); return true; }
  const headers = {
    'Content-Type': 'application/vnd.android.package-archive',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=300',
    'Content-Disposition': `attachment; filename="${filename}"`,
  };
  const range = String(req.headers.range || '');
  if (!range) {
    headers['Content-Length'] = info.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return true; }
    createReadStream(filePath).pipe(res);
    return true;
  }
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end(); return true; }
  let start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2] || 0));
  let end = match[2] ? Number(match[2]) : info.size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= info.size) {
    res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
    return true;
  }
  end = Math.min(end, info.size - 1);
  headers['Content-Length'] = end - start + 1;
  headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  res.writeHead(206, headers);
  if (req.method === 'HEAD') { res.end(); return true; }
  createReadStream(filePath, { start, end }).pipe(res);
  return true;
}

export { releaseRoot, readManifest, publicBase };
