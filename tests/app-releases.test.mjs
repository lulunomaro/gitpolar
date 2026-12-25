import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicBase } from '../backend/app-releases.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(done => setTimeout(done, ms));
async function freePort() { const server = await import('node:net').then(({createServer}) => createServer()); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = server.address().port; await new Promise(done => server.close(done)); return port; }
async function launch() {
  const directory = await mkdtemp(join(tmpdir(), 'gitpolar-app-release-')); const port = await freePort();
  for (const name of ['server.mjs', 'package.json', 'backend', 'templates', 'app', 'apps/android/releases', 'assets', 'login', 'ui']) await cp(join(source, name), join(directory, name), { recursive: true });
  await symlink(join(source, 'node_modules'), join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const origin = `http://127.0.0.1:${port}`; const child = spawn(process.execPath, ['server.mjs'], { cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'test', AUTH_PROVIDER: 'feishu', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DATA_DIR: join(directory, 'data'), FEISHU_CLI_BIN: join(directory, 'none.exe'), FEISHU_CLI_CONFIG_DIR: join(directory, 'none') } });
  const output = []; child.stdout.on('data', chunk => output.push(chunk.toString())); child.stderr.on('data', chunk => output.push(chunk.toString())); const exit = once(child, 'exit');
  for (let index = 0; index < 200; index += 1) { try { if ((await fetch(`${origin}/api/health`)).ok) return { directory, origin, child, stop: async () => { child.kill(); await exit; }, output }; } catch {} await pause(50); }
  child.kill(); await exit; throw new Error(output.join(''));
}

test('Android release API, range downloads, latest hot-read, and app page', { timeout: 30_000 }, async t => {
  const server = await launch(); t.after(server.stop);
  const latest = await fetch(`${server.origin}/api/app/android/latest`); assert.equal(latest.status, 200); const manifest = await latest.json();
  const diskManifest = JSON.parse(await readFile(join(source, 'apps/android/releases/latest.json'), 'utf8'));
  assert.equal(manifest.versionCode, diskManifest.versionCode); assert.equal(manifest.versionName, diskManifest.versionName); assert.match(manifest.apkUrl, /\/api\/app\/android\/download$/); assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
  assert.equal(typeof manifest.notes, 'string');
  const head = await fetch(`${server.origin}/api/app/android/download`, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), manifest.sizeBytes);
  assert.equal(head.headers.get('x-apk-sha256'), manifest.sha256);
  assert.equal(head.headers.get('x-apk-version-code'), String(manifest.versionCode));
  const range = await fetch(`${server.origin}/api/app/android/download`, { headers: { range: 'bytes=0-31' } }); assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 32); assert.match(range.headers.get('content-range'), /^bytes 0-31\//);
  const invalid = await fetch(`${server.origin}/api/app/android/releases/../latest.json`); assert.equal(invalid.status, 404);
  const page = await fetch(`${server.origin}/app/`); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy'), /script-src 'self'/); assert.match(await page.text(), /下载 Android App/);
  const manifestPath = join(server.directory, 'apps/android/releases/latest.json'); const updated = JSON.parse(await readFile(manifestPath, 'utf8')); updated.versionName = '9.9.9'; updated.versionCode = diskManifest.versionCode + 1; await import('node:fs/promises').then(({writeFile}) => writeFile(manifestPath, JSON.stringify(updated)));
  const hot = await (await fetch(`${server.origin}/api/app/android/latest`)).json(); assert.equal(hot.versionCode, diskManifest.versionCode + 1); assert.equal(hot.versionName, '9.9.9');
  assert.match(hot.webBuild, /^[a-f0-9]{16}$/);
});

test('Android release API chooses request protocol and exposes a real web build', { timeout: 30_000 }, async t => {
  const server = await launch(); t.after(server.stop);
  assert.equal(publicBase({ headers: { host: '10.24.4.208:4317' } }), 'http://10.24.4.208:4317');
  assert.equal(publicBase({ headers: { host: 'work.polarbearplan.cn', 'x-forwarded-proto': 'https' } }), 'https://work.polarbearplan.cn');
  const manifest = await (await fetch(`${server.origin}/api/app/android/latest`)).json();
  assert.match(manifest.webBuild, /^[a-f0-9]{16}$/);
});
