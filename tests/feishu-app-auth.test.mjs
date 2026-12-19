import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function launch(directory) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const preload = join(directory, 'mock-feishu-fetch.mjs');
  await writeFile(preload, `
    globalThis.fetch = async (url, options = {}) => {
      const address = new URL(url);
      const body = options.body ? JSON.parse(options.body) : {};
      const json = value => new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json'}});
      if (address.href === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
        if (!body.code_verifier || body.code !== 'success-code') return json({error: 'invalid_grant'});
        return json({access_token: 'member', expires_in: 7200});
      }
      if (address.pathname === '/open-apis/authen/v1/user_info') {
        return json({code: 0, data: {open_id: 'ou_app-member', tenant_key: 'team-tenant', name: 'App 成员'}});
      }
      throw new Error('Unexpected Feishu request: ' + address.href);
    };
  `);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'server.mjs'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      AUTH_PROVIDER: 'feishu',
      HOST: '127.0.0.1',
      PORT: String(port),
      APP_ORIGIN: origin,
      DATA_DIR: join(directory, 'data'),
      FEISHU_APP_ID: 'test-app',
      FEISHU_APP_SECRET: 'test-secret',
      FEISHU_ALLOWED_TENANTS: 'team-tenant',
      FEISHU_PERSONAL_WORKSPACES: 'true',
      WORKSPACE_FILES_DIR: join(directory, 'files'),
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      FEISHU_WAREHOUSE_AUTO_SYNC: 'false',
    },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  for (let i = 0; i < 200; i += 1) {
    try {
      if ((await fetch(`${origin}/api/health`)).ok) return {
        origin,
        async stop() {
          if (child.exitCode !== null) return;
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        },
      };
    } catch {}
    await pause(50);
  }
  child.kill();
  throw new Error(`Test server failed\n${output}`);
}

async function request(server, path, {cookie, headers = {}} = {}) {
  const response = await fetch(server.origin + path, {
    redirect: 'manual',
    headers: {Origin: server.origin, ...(cookie ? {Cookie: cookie} : {}), ...headers},
  });
  return {
    response,
    body: await response.text(),
    location: response.headers.get('location'),
    cookies: response.headers.getSetCookie(),
  };
}

function cookieHeader(cookies) {
  return cookies.map(value => value.split(';', 1)[0]).join('; ');
}

function authStart(server, challenge = 'A'.repeat(43)) {
  return request(server, `/auth/feishu?app=android&appChallenge=${challenge}&returnTo=%2F%23%2Fworkbench`);
}

const challengeFor = verifier => createHash('sha256').update(verifier).digest('base64url');

test('Feishu Android OAuth returns a one-time bridge ticket and exchanges it for a WebView session', {timeout: 45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-feishu-app-auth-'));
  let server;
  try {
    server = await launch(directory);
    for (const asset of ['/login/app-return.js', '/login/app-return.css']) {
      const assetResponse = await fetch(server.origin + asset);
      assert.equal(assetResponse.status, 200);
    }
    const verifier = 'server-verifier';
    const challenge = challengeFor(verifier);
    const start = await authStart(server, challenge);
    assert.equal(start.response.status, 302);
    assert.equal(new URL(start.location).origin, 'https://accounts.feishu.cn');
    assert.equal(start.cookies.length, 1);
    const authorization = new URL(start.location);
    const state = authorization.searchParams.get('state');
    const callbackCookie = cookieHeader(start.cookies);

    const callback = await request(server, `/auth/feishu/callback?code=success-code&state=${encodeURIComponent(state)}`, {cookie: callbackCookie});
    assert.equal(callback.response.status, 200);
    assert.match(callback.response.headers.get('cache-control'), /no-store/);
    assert.equal(callback.response.headers.get('content-security-policy'), "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    assert.match(callback.body, /data-deep-link="gitpolar:\/\/auth\/callback\?ticket=/);
    assert.match(callback.body, /href="gitpolar:\/\/auth\/callback\?ticket=/);
    assert.match(callback.body, /<script src="\/login\/app-return\.js" defer><\/script>/);
    assert.doesNotMatch(callback.body, /<script>[^<]/);
    assert.doesNotMatch(callback.body, /style=/);
    const ticket = new URL(callback.body.match(/data-deep-link="([^"]+)"/)[1]).searchParams.get('ticket');
    assert.ok(ticket);

    const exchange = await request(server, `/auth/app-exchange?ticket=${encodeURIComponent(ticket)}&verifier=${encodeURIComponent(verifier)}`);
    assert.equal(exchange.response.status, 302);
    assert.equal(exchange.location, '/#/workbench');
    assert.match(exchange.cookies.join(';'), /gitpolar_session=/);
    const session = cookieHeader(exchange.cookies);
    const who = await request(server, '/api/session', {cookie: session});
    assert.equal(who.response.status, 200);
    assert.equal(JSON.parse(who.body).user.name, 'App 成员');

    const replay = await request(server, `/auth/app-exchange?ticket=${encodeURIComponent(ticket)}&verifier=${encodeURIComponent(verifier)}`);
    assert.equal(replay.response.status, 302);
    assert.equal(replay.location, '/login/?auth=failed');
  } finally {
    await server?.stop();
    await rm(directory, {recursive: true, force: true});
  }
});

test('wrong verifier consumes the ticket and cancellation returns an app error bridge', {timeout: 45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-feishu-app-auth-errors-'));
  let server;
  try {
    server = await launch(directory);
    const verifier = 'server-verifier';
    const challenge = challengeFor(verifier);
    const start = await authStart(server, challenge);
    const state = new URL(start.location).searchParams.get('state');
    const callbackCookie = cookieHeader(start.cookies);
    const callback = await request(server, `/auth/feishu/callback?code=success-code&state=${encodeURIComponent(state)}`, {cookie: callbackCookie});
    const ticket = new URL(callback.body.match(/data-deep-link="([^"]+)"/)[1]).searchParams.get('ticket');
    const wrong = await request(server, `/auth/app-exchange?ticket=${encodeURIComponent(ticket)}&verifier=wrong-verifier`);
    assert.equal(wrong.response.status, 302);
    assert.equal(wrong.location, '/login/?auth=failed');
    const replay = await request(server, `/auth/app-exchange?ticket=${encodeURIComponent(ticket)}&verifier=${encodeURIComponent(verifier)}`);
    assert.equal(replay.response.status, 302);
    assert.equal(replay.location, '/login/?auth=failed');

    const cancelledStart = await authStart(server, challenge);
    const cancelledState = new URL(cancelledStart.location).searchParams.get('state');
    const cancelled = await request(server, `/auth/feishu/callback?error=access_denied&state=${encodeURIComponent(cancelledState)}`, {cookie: cookieHeader(cancelledStart.cookies)});
    assert.equal(cancelled.response.status, 200);
    assert.match(cancelled.body, /gitpolar:\/\/auth\/callback\?error=cancelled/);
    assert.match(cancelled.body, /data-intent-link="intent:\/\/auth\/callback\?error=cancelled/);
  } finally {
    await server?.stop();
    await rm(directory, {recursive: true, force: true});
  }
});
