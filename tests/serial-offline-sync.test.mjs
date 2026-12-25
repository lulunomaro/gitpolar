import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));

async function listJsFilesRecursive(absDir, baseDir = absDir) {
  const entries = await readdir(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const full = join(absDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...await listJsFilesRecursive(full, baseDir));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

test('build-serial-offline.mjs --check passes and offline.html is deterministic and self-contained', async () => {
  const scriptPath = join(REPO_ROOT, 'scripts', 'build-serial-offline.mjs');
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--check'], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  assert.match(stdout, /serial\/offline\.html is in sync/);

  const { generateOfflineHtml } = await import('../scripts/build-serial-offline.mjs');
  const [first, second, onDisk] = await Promise.all([
    generateOfflineHtml(),
    generateOfflineHtml(),
    readFile(join(REPO_ROOT, 'serial', 'offline.html'), 'utf8'),
  ]);
  assert.equal(first, second, 'offline.html build must be byte-for-byte deterministic');
  assert.equal(onDisk, first, 'disk serial/offline.html must match built output');

  // Zero external script/stylesheet links and zero online-only leaks
  assert.doesNotMatch(onDisk, /<script\b[^>]*\bsrc=/i, 'offline.html must not contain external <script src=...>');
  assert.doesNotMatch(onDisk, /<link\b[^>]*\brel=['"]stylesheet['"]/i, 'offline.html must not contain external stylesheet links');
  assert.ok(!onDisk.includes('/api/serial/bridge'), 'offline.html must not contain /api/serial/bridge');
  assert.ok(!onDisk.includes('/api/session'), 'offline.html must not contain /api/session');
  assert.ok(!onDisk.includes('install-lan-ca'), 'offline.html must not contain LAN cert installer references');
  assert.ok(!onDisk.includes('createMcpBridge'), 'offline.html must tree-shake mcp-bridge');
  assert.ok(!onDisk.includes('createOnlineBootstrap'), 'offline.html must tree-shake online-bootstrap');
  assert.ok(!onDisk.includes('id="serial-cert-dialog"'), 'offline.html must strip online cert dialog DOM');
  assert.ok(!onDisk.includes('id="mcp-bridge-field"'), 'offline.html must strip online MCP bridge DOM');
  assert.doesNotMatch(onDisk, /padding:\s*1\s*;/, 'offline.html must not contain unitless padding: 1; typo');

  // Required offline standalone markers and valid inline scripts
  assert.ok(onDisk.includes('<title>standrobot串口 · 离线工作台</title>'));
  assert.ok(onDisk.includes('window.__STANDROBOT_OFFLINE_STANDALONE = true;'));
  assert.ok(onDisk.includes('class="serialweb-root layout-expanded runtime-local"'));
  assert.ok(onDisk.includes('.gp-clipboard-sink'));
  assert.ok(onDisk.includes('USB_COM_PORT_FILTERS'));
  assert.ok(onDisk.includes('https://www.gnu.org/licenses/agpl-3.0.html'));
  assert.ok(onDisk.includes('AI-PROMPT:BEGIN') && onDisk.includes('AI-PROMPT:END'));

  const inlineScripts = [...onDisk.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(inlineScripts.length, 2, 'offline.html should contain exactly 2 inline scripts (bootstrap + app bundle)');
  for (const match of inlineScripts) {
    const code = match[1].replace(/<\\\/script/gi, '</script');
    assert.doesNotThrow(() => new Function(code), 'inline script in offline.html must parse cleanly');
  }
});

test('serial ES modules use relative imports only, have zero circular dependencies, and pass pure parser/encoding checks', async () => {
  const serialModulesDir = join(REPO_ROOT, 'serial', 'modules');
  const relFiles = await listJsFilesRecursive(serialModulesDir);
  assert.ok(relFiles.length >= 10, 'expected modularized files under serial/modules/');

  const allFiles = ['app.js', ...relFiles.map((f) => `modules/${f}`)];
  const graph = new Map();
  const importRe = /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

  for (const rel of allFiles) {
    const abs = join(REPO_ROOT, 'serial', rel);
    const src = await readFile(abs, 'utf8');
    const deps = [];
    for (const match of src.matchAll(importRe)) {
      const spec = match[1];
      assert.ok(!spec.startsWith('/'), `${rel} must use relative ESM import paths, got "${spec}"`);
      if (spec.startsWith('.')) {
        const resolved = resolve(abs, '..', spec);
        deps.push(resolved);
      }
    }
    graph.set(abs, deps);
  }

  // DFS cycle detection across all serial ES modules
  const visiting = new Set();
  const visited = new Set();
  const visit = (node, stack) => {
    if (visiting.has(node)) {
      assert.fail(`Circular ESM dependency detected: ${[...stack, node].join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (graph.has(dep)) visit(dep, [...stack, node]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of graph.keys()) visit(node, []);

  // Encoding & null-safe escapeHtml regression test (fixes original serial/app.js:589 bug)
  const encoding = await import('../serial/modules/encoding.js');
  assert.equal(encoding.escapeHtml(null), '');
  assert.equal(encoding.escapeHtml(undefined), '');
  assert.equal(encoding.escapeHtml(''), '');
  assert.equal(encoding.escapeHtml(0), '0');
  assert.equal(
    encoding.escapeHtml(`<script>alert("x" & 'y')</script>`),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
  );

  // Payload framing & HEX parsing
  assert.deepEqual(Array.from(encoding.parseHexString('AA 55 0x01 02')), [0xaa, 0x55, 0x01, 0x02]);
  const builtFrame = encoding.buildPayloadFrame('PING', { sendMode: 'ascii', appendNewline: true, newlineMode: 'rn', textEncoding: 'utf-8' });
  assert.deepEqual(Array.from(builtFrame.bytes), [0x50, 0x49, 0x4e, 0x47, 0x0d, 0x0a]);

  // Text parser & auto-rule detection
  const textParser = await import('../serial/modules/parsers/text-parser.js');
  const detected = textParser.buildAutoDetectedRule([
    { direction: 'rx', text: 'temp=24.5,rpm=1200' },
    { direction: 'rx', text: 'temp=25.1,rpm=1250' },
  ]);
  assert.equal(detected.rule, '/name0=/float0');
  const parsedText = textParser.applyTemplateRule('temp=25.1,rpm=1250', detected.rule);
  assert.equal(parsedText?.values?.temp, 25.1);
  assert.equal(parsedText?.values?.rpm, 1250);

  // Binary schema parser
  const binaryParser = await import('../serial/modules/parsers/binary-parser.js');
  const schema = [
    { kind: 'header', value: 'A5' },
    { kind: 'data', dataType: 'uint16le', name: 'speed' },
    { kind: 'checksum', name: 'sum' },
    { kind: 'footer', value: '5A' },
  ];
  const binFrameBytes = [0x00, 0xa5, 0x34, 0x12, (0x34 + 0x12) & 0xff, 0x5a];
  const extracted = binaryParser.extractBinarySchemaFramesFromBytes(binFrameBytes, schema);
  assert.equal(extracted.frames.length, 1);
  assert.equal(extracted.frames[0].values.speed, 0x1234);

  // StandardRobot++ protocol CRC & IMU frame decode
  const robotProto = await import('../serial/modules/parsers/robot-protocol.js');
  const imuPayload = new Uint8Array(28);
  const imuView = new DataView(imuPayload.buffer);
  imuView.setUint32(0, 12345, true);
  imuView.setFloat32(4, 0.5, true);
  imuView.setFloat32(8, -0.25, true);
  imuView.setFloat32(12, 0.125, true);
  const decodedImu = robotProto.decodeRobotPayload(2, imuPayload);
  assert.equal(decodedImu.deviceTimestamp, 12345);
  assert.ok(Math.abs(decodedImu.values['imu.yaw'] - 0.5) < 1e-6);
  assert.ok(Math.abs(decodedImu.values['imu.pitch'] - (-0.25)) < 1e-6);
  assert.ok(Math.abs(decodedImu.values['imu.roll'] - 0.125) < 1e-6);

  // FFT spectrum calculation
  const charts = await import('../serial/modules/charts.js');
  const samples = Array.from({ length: 64 }, (_, i) => Math.sin((2 * Math.PI * 8 * i) / 64));
  const spectrum = charts.computeSpectrum(samples, 64, { windowFunction: 'rect', removeDc: true });
  const peak = spectrum.reduce((best, p) => (!best || p.a > best.a ? p : best), null);
  assert.equal(Math.round(peak.f), 8);
});

test('server serves /serial/modules/**/*.js, /ui/core/*.js, and /serial/offline.html with expected status and CSP', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitpolar-serial-modules-'));
  const child = fork(new URL('./procurement-fixture.mjs', import.meta.url), [], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      WORKSPACE_NAME: 'polar-lab',
      APP_ORIGIN_ALIASES: '',
      FEISHU_APP_ID: '',
      FEISHU_APP_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let errors = '';
  child.stderr.on('data', (b) => { errors += b; });
  child.stdout.resume();
  const origin = await Promise.race([
    once(child, 'message').then(([v]) => v),
    once(child, 'exit').then(() => { throw new Error(errors); }),
  ]);

  try {
    const indexRes = await fetch(`${origin}/serial/`);
    assert.equal(indexRes.status, 200);
    const indexCsp = indexRes.headers.get('content-security-policy') || '';
    assert.match(indexCsp, /script-src 'self';/);
    assert.doesNotMatch(indexCsp, /script-src[^;]*unsafe-inline/);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('<script type="module" src="/serial/app.js"></script>'));

    const offlineRes = await fetch(`${origin}/serial/offline.html`);
    assert.equal(offlineRes.status, 200);
    const offlineCsp = offlineRes.headers.get('content-security-policy') || '';
    assert.match(offlineCsp, /script-src[^;]*'unsafe-inline'/);
    const offlineBody = await offlineRes.text();
    const diskOffline = await readFile(join(REPO_ROOT, 'serial', 'offline.html'), 'utf8');
    assert.equal(offlineBody, diskOffline);

    const moduleFiles = await listJsFilesRecursive(join(REPO_ROOT, 'serial', 'modules'));
    assert.ok(moduleFiles.length >= 10);
    for (const rel of moduleFiles) {
      const url = `/serial/modules/${rel}`;
      const res = await fetch(`${origin}${url}`);
      assert.equal(res.status, 200, `${url} should return 200`);
      assert.match(res.headers.get('content-type') || '', /text\/javascript/, `${url} MIME type`);
      const text = await res.text();
      assert.ok(text.length > 100, `${url} should be non-empty`);
    }

    for (const coreUrl of ['/ui/core/escape.js', '/ui/core/lifecycle.js', '/ui/core/clipboard.js']) {
      const res = await fetch(`${origin}${coreUrl}`);
      assert.equal(res.status, 200, `${coreUrl} should return 200`);
      assert.match(res.headers.get('content-type') || '', /text\/javascript/, `${coreUrl} MIME type`);
    }
  } finally {
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.send('stop');
      await done;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
