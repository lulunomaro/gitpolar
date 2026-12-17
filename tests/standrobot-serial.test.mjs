import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);

test('standrobot串口 serves adapted Web Serial workbench, navigation labels, and dual HTTP/HTTPS LAN origins', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-standrobot-serial-'));
  const caPath = join(dir, 'gitpolar-lan-ca.crt');
  const dummyCert = '-----BEGIN CERTIFICATE-----\nMIIB+zCCAWOgAwIBAgIUTEST\n-----END CERTIFICATE-----\n';
  await writeFile(caPath, dummyCert);

  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: 'http://10.24.4.208,https://10.24.4.208,https://gitpolar.10-24-4-208.sslip.io',
      LAN_CA_CERT_FILE: caPath,
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let errors = '';
  child.stderr.on('data', b => { errors += b; });
  child.stdout.resume();
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    once(child, 'exit').then(() => { throw new Error(errors); }),
  ]);
  const port = Number(new URL(origin).port);

  const atHost = (host, path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        host,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonValue = null;
        try { jsonValue = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json: jsonValue });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });

  try {
    // 1. Static routes & strict CSP on /serial/
    const page = await fetch(origin + '/serial/');
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self';/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /font-src 'self'/);
    const html = await page.text();
    assert.ok(html.includes('<title>standrobot串口 · gitpolar</title>'));
    assert.ok(html.includes('/ui/appearance.js'));
    assert.ok(html.includes('/ui/github.css'));
    assert.ok(html.includes('/ui/shell.js'));
    assert.ok(html.includes('/serial/app.js'));
    assert.ok(html.includes('StandardRobot++ 协议'));

    for (const asset of ['/serial/bootstrap.js', '/serial/app.js', '/serial/styles.css', '/serial/offline.html', '/serial/LICENSE']) {
      const res = await fetch(origin + asset);
      assert.equal(res.status, 200, asset);
      const bodyText = await res.text();
      assert.ok(bodyText.length > 500, asset);
    }

    const caRes = await fetch(origin + '/serial/gitpolar-lan-ca.crt');
    assert.equal(caRes.status, 200);
    assert.equal(await caRes.text(), dummyCert);

    const caCmdRes = await atHost('10.24.4.208', '/serial/install-lan-ca.cmd');
    assert.equal(caCmdRes.status, 200);
    assert.ok(caCmdRes.text.includes(Buffer.from(dummyCert).toString('base64')));
    assert.match(caCmdRes.text, /certutil -user -addstore Root/);

    const caPsRes = await atHost('10.24.4.208', '/serial/install-lan-ca.ps1');
    assert.equal(caPsRes.status, 200);
    assert.ok(caPsRes.text.includes(Buffer.from(dummyCert).toString('base64')));
    assert.match(caPsRes.text, /certutil\.exe -user -addstore Root/);

    const appJsText = await (await fetch(origin + '/serial/app.js')).text();
    assert.ok(appJsText.includes('USB_COM_PORT_FILTERS'));
    assert.ok(appJsText.includes('0x0483') && appJsText.includes('0x1A86') && appJsText.includes('0x303A'));
    assert.ok(html.includes('only-usb-com'));
    assert.ok(html.includes('serial-cert-dialog'));
    assert.ok(html.includes('gp-serial-tabs'));
    assert.ok(html.includes('gp-serial-heading'));

    // 2. Site-wide naming check for standrobot串口
    for (const rel of ['ui/navigation.js', 'ui/shell.js', 'ui/github-app.js', 'app.js', 'ui/guide.js']) {
      const content = await readFile(new URL(rel, root), 'utf8');
      assert.ok(content.includes('standrobot串口'), rel + ' should contain standrobot串口');
    }

    // 3. Dual HTTP + HTTPS on same LAN IP shares session cookie & honors X-Forwarded-Proto
    const setup = await atHost('10.24.4.208', '/api/setup', {
      method: 'POST',
      headers: { origin: 'http://10.24.4.208', 'x-forwarded-proto': 'http' },
      body: { username: 'owner', password: 'standrobot-serial-password' },
    });
    assert.equal(setup.status, 201);
    const setCookie = setup.headers['set-cookie']?.[0] || '';
    assert.ok(!setCookie.includes('; Secure'), 'dual HTTP/HTTPS LAN host cookie must remain usable on HTTP');
    const sessionCookie = setCookie.split(';')[0];

    const httpsSession = await atHost('10.24.4.208', '/api/session', {
      headers: { cookie: sessionCookie, 'x-forwarded-proto': 'https' },
    });
    assert.equal(httpsSession.status, 200);
    assert.equal(httpsSession.json.origin, 'https://10.24.4.208');
    assert.equal(httpsSession.json.user?.username, 'owner');
    const renewedCookie = httpsSession.headers['set-cookie']?.[0] || '';
    assert.ok(!renewedCookie.includes('; Secure'), 'HTTPS renewal must not lock session out of HTTP LAN origin');

    // Theme save from HTTPS /serial/ passes Origin check and persists
    const saveTheme = await atHost('10.24.4.208', '/api/me/appearance', {
      method: 'PUT',
      headers: { cookie: sessionCookie, origin: 'https://10.24.4.208', 'x-forwarded-proto': 'https' },
      body: { preset: 'github', colorMode: 'dark' },
    });
    assert.equal(saveTheme.status, 200);
    assert.deepEqual(saveTheme.json, { preset: 'github', colorMode: 'dark' });

    // HTTP write on the same LAN host still passes too
    const saveHttpTheme = await atHost('10.24.4.208', '/api/me/appearance', {
      method: 'PUT',
      headers: { cookie: sessionCookie, origin: 'http://10.24.4.208', 'x-forwarded-proto': 'http' },
      body: { preset: 'github', colorMode: 'light' },
    });
    assert.equal(saveHttpTheme.status, 200);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
