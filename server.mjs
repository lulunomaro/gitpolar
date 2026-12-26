import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { serveStatic } from './backend/static-assets.mjs';
import { createRuntimeTracker } from './backend/http/runtime-fingerprint.mjs';
import { staticAssets } from './backend/http/static-manifest.mjs';
import { createRepoEvents } from './backend/http/repo-events.mjs';

const envFile = fileURLToPath(new URL('./.env', import.meta.url));
if (existsSync(envFile)) loadEnvFile(envFile);

const { origin, originAliases, host, port, namespace, githubConfigured, authProvider } = await import('./backend/config.mjs');
const { withRequestOrigin } = await import('./backend/request-origin.mjs');
const { db } = await import('./backend/store.mjs');
const { HttpError, json } = await import('./backend/auth.mjs');
const { git, installHook } = await import('./backend/git.mjs');
const { api } = await import('./backend/api.mjs');
const { startCI } = await import('./backend/ci.mjs');
const { beginOAuth, finishOAuth } = await import('./backend/oauth.mjs');
const { beginFeishu, finishFeishu, exchangeFeishuAppTicket } = await import('./backend/feishu.mjs');
const { startWarehouseSync } = await import('./backend/feishu-warehouse.mjs');
const { startCainiaoAutoSync, startProcurementTrashCleanup } = await import('./backend/procurement.mjs');
const { startProcurementNotifications } = await import('./backend/procurement-notify.mjs');
const { startHomeworkNotifications } = await import('./backend/homework-notify.mjs');
const { closeNotificationStreams } = await import('./backend/notifications.mjs');
const { shutdownFeishuCli } = await import('./backend/feishu-cli.mjs');
const { handleAppReleaseRequest } = await import('./backend/app-releases.mjs');
const { handleProcurementMcp } = await import('./backend/procurement-mcp.mjs');
const { handleAppSyncMcp } = await import('./backend/app-sync.mjs');
const { handleUserMcp } = await import('./backend/user-mcp.mjs');
const { applyBaseSecurityHeaders, applyRouteCsp, normalizeRequestUrl, handleHealthCors } = await import('./backend/http/security-headers.mjs');
const { handleLanCaRequest } = await import('./backend/http/lan-ca.mjs');
const { handleGitHttpRequest } = await import('./backend/http/git-http.mjs');

const runtime = await createRuntimeTracker(new URL('./', import.meta.url));
const { events, changed } = createRepoEvents();

async function handle(req, res) {
  applyBaseSecurityHeaders(res);
  const { redirected, url, path } = normalizeRequestUrl(req, origin, res);
  if (redirected) return;
  applyRouteCsp(res, path);
  if (handleHealthCors(req, res, origin, originAliases, path)) return;
  if (await handleLanCaRequest(req, res, path)) return;
  if (path === '/api/runtime' && req.method === 'GET') return json(res, await runtime.getPayload());
  if (path.startsWith('/api/app/android/') && await handleAppReleaseRequest(req, res, path, runtime.build)) return;
  if (path === '/mcp' || path === '/mcp/') return handleUserMcp(req, res, { changed, events });
  if (path === '/mcp/procurement') return handleProcurementMcp(req, res);
  if (path === '/mcp/dev-sync') return handleAppSyncMcp(req, res);
  if (path.startsWith('/api/')) return api(req, res, path, url.searchParams, changed, events);
  if (path === '/auth/logout' && req.method === 'POST') return api(req, res, '/api/logout', url.searchParams, changed, events);
  if (path === '/auth/feishu' && req.method === 'GET') return beginFeishu(req, res, url.searchParams);
  if (path === '/auth/feishu/callback' && req.method === 'GET') return finishFeishu(req, res, url.searchParams);
  if (path === '/auth/app-exchange' && req.method === 'GET') return exchangeFeishuAppTicket(req, res, url.searchParams);
  if (authProvider === 'feishu' && path.startsWith('/auth/github')) throw new HttpError(403, '当前仅支持飞书登录。');
  if (githubConfigured && path === '/auth/github' && req.method === 'GET') return beginOAuth(res);
  if (githubConfigured && path === '/auth/github/callback' && req.method === 'GET') return finishOAuth(req, res, url.searchParams);
  if (await handleGitHttpRequest(req, res, path, url, changed)) return;
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持此请求方法。');
  const asset = staticAssets.get(path);
  if (!asset) throw new HttpError(404, '未找到。');
  if (path.startsWith('/tools/') && path.endsWith('.ps1')) res.setHeader('Content-Disposition', 'attachment; filename=' + path.split('/').at(-1));
  return serveStatic(req, res, asset);
}

async function drainSmallUnreadBody(req, status) {
  if (req.complete || req.destroyed || status === 413) return;
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > 64 * 1024) return;
  await new Promise(resolve => {
    let bytes = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', done);
      req.off('close', done);
      req.off('error', done);
      resolve();
    };
    const onData = chunk => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) done();
    };
    const timer = setTimeout(done, 50);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', done);
    req.once('close', done);
    req.once('error', done);
    req.resume();
  });
}

const version = (await git(null, ['--version'])).trim();
for (const repo of db.prepare("SELECT * FROM repos WHERE status='ready'").all()) await installHook(repo);
export const server = createServer((req, res) => withRequestOrigin(req, () => {
  handle(req, res).catch(async error => {
    try {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (!(error instanceof HttpError)) console.error('gitpolar request failed:', error?.message || error);
      const status = Number.isInteger(error?.status) ? error.status : 500;
      await drainSmallUnreadBody(req, status);
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.on('error', () => {});
        req.resume();
      }
      json(res, { error: error instanceof HttpError ? error.message : '服务器未能完成请求。' }, status);
    } catch {
      try { res.destroy(); } catch {}
    }
  });
}));
server.requestTimeout = 0;
server.listen(port, host, () => {
  console.log(`gitpolar listening on ${host}:${port}. Open ${origin.origin}`);
  console.log(`${version}; Smart HTTP + Git LFS enabled; workspace ${namespace}`);
});

startCI(changed);
const { startAlbumAI } = await import('./backend/album-ai.mjs');
const stopAlbumAI = startAlbumAI(events);
const stopWarehouseSync = startWarehouseSync();
const stopCainiaoSync = startCainiaoAutoSync();
const stopTrashCleanup = startProcurementTrashCleanup();
const stopProcurementNotify = startProcurementNotifications();
const stopHomeworkNotify = startHomeworkNotifications();
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  stopAlbumAI();
  stopWarehouseSync?.();
  stopCainiaoSync?.();
  stopTrashCleanup?.();
  await stopProcurementNotify?.();
  await stopHomeworkNotify?.();
  closeNotificationStreams();
  events.removeAllListeners();
  server.closeAllConnections();
  await shutdownFeishuCli();
  server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
