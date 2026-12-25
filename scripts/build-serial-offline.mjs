import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = realpathSync(resolve(SCRIPT_DIR, '..'));
const SERIAL_DIR = resolve(REPO_ROOT, 'serial');
const OFFLINE_HTML_PATH = resolve(SERIAL_DIR, 'offline.html');

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function escapeInlineTag(text, tagName) {
  const re = new RegExp(`<\\/${tagName}`, 'gi');
  return String(text).replace(re, `<\\/${tagName}`);
}

function stripOnlineOnlyBlocks(html) {
  return html.replace(/[ \t]*<!--\s*@online-only:start\s*-->[\s\S]*?<!--\s*@online-only:end\s*-->[ \t]*\n?/g, '');
}

export async function generateOfflineHtml() {
  const [indexHtmlRaw, stylesCssRaw, overridesCssRaw, bootstrapJsRaw, bundleResult] = await Promise.all([
    readFile(resolve(SERIAL_DIR, 'index.html'), 'utf8'),
    readFile(resolve(SERIAL_DIR, 'styles.css'), 'utf8'),
    readFile(resolve(SERIAL_DIR, 'offline-overrides.css'), 'utf8'),
    readFile(resolve(SERIAL_DIR, 'bootstrap.js'), 'utf8'),
    build({
      absWorkingDir: REPO_ROOT,
      entryPoints: [resolve(SERIAL_DIR, 'app.js')],
      bundle: true,
      minify: false,
      minifySyntax: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      write: false,
      legalComments: 'inline',
      define: {
        __SERIAL_OFFLINE_BUILD__: 'true',
      },
    }),
  ]);

  if (!bundleResult.outputFiles || bundleResult.outputFiles.length !== 1) {
    throw new Error('esbuild did not produce a single offline bundle output');
  }

  const bundledJs = normalizeLf(bundleResult.outputFiles[0].text).trim();
  const bootstrapJs = normalizeLf(bootstrapJsRaw).trim();
  const combinedCss = `${normalizeLf(overridesCssRaw).trim()}\n\n${normalizeLf(stylesCssRaw).trim()}`;

  const safeCss = escapeInlineTag(combinedCss, 'style');
  const safeBootstrapJs = escapeInlineTag(bootstrapJs, 'script');
  const safeBundledJs = escapeInlineTag(bundledJs, 'script');

  let html = normalizeLf(indexHtmlRaw);
  html = stripOnlineOnlyBlocks(html);

  const titleTarget = '<title>standrobot串口 · gitpolar</title>';
  if (!html.includes(titleTarget)) {
    throw new Error('serial/index.html missing expected <title> tag');
  }
  html = html.replace(titleTarget, '<title>standrobot串口 · 离线工作台</title>');

  const styleLinkTarget = '<link rel="stylesheet" href="/serial/styles.css">';
  if (!html.includes(styleLinkTarget)) {
    throw new Error('serial/index.html missing /serial/styles.css link');
  }
  html = html.replace(styleLinkTarget, () => `<style>\n${safeCss}\n  </style>`);

  const bootstrapTarget = '<script src="/serial/bootstrap.js"></script>';
  if (!html.includes(bootstrapTarget)) {
    throw new Error('serial/index.html missing /serial/bootstrap.js script');
  }
  html = html.replace(
    bootstrapTarget,
    () => `<script>\nwindow.__STANDROBOT_OFFLINE_STANDALONE = true;\n${safeBootstrapJs}\n  </script>`,
  );

  const appModulePattern = /[ \t]*<script\s+type="module"\s+src="\/serial\/app\.js"><\/script>[ \t]*\n?/;
  if (!appModulePattern.test(html)) {
    throw new Error('serial/index.html missing <script type="module" src="/serial/app.js">');
  }
  html = html.replace(appModulePattern, '');

  const rootDivTarget = '<div id="serialweb-root" class="serialweb-root layout-expanded">';
  if (!html.includes(rootDivTarget)) {
    throw new Error('serial/index.html missing #serialweb-root container');
  }
  html = html.replace(rootDivTarget, '<div id="serialweb-root" class="serialweb-root layout-expanded runtime-local">');

  html = html.replace(
    'href="/serial/LICENSE"',
    'href="https://www.gnu.org/licenses/agpl-3.0.html"',
  );

  const bodyCloseTarget = '</body>';
  const bodyCloseIndex = html.lastIndexOf(bodyCloseTarget);
  if (bodyCloseIndex < 0) {
    throw new Error('serial/index.html missing </body> closing tag');
  }
  html = `${html.slice(0, bodyCloseIndex)}  <script>\n${safeBundledJs}\n  </script>\n${html.slice(bodyCloseIndex)}`;

  // Ensure deterministic single trailing newline and verify zero external/online leaks.
  html = `${normalizeLf(html).trimEnd()}\n`;

  if (/<script\b[^>]*\bsrc=/i.test(html)) {
    throw new Error('Generated offline.html unexpectedly contains an external <script src=...>');
  }
  if (/<link\b[^>]*\brel=["']stylesheet["']/i.test(html)) {
    throw new Error('Generated offline.html unexpectedly contains an external stylesheet link');
  }
  if (html.includes('/api/serial/bridge')) {
    throw new Error('Generated offline.html unexpectedly contains /api/serial/bridge');
  }
  if (html.includes('install-lan-ca')) {
    throw new Error('Generated offline.html unexpectedly contains install-lan-ca');
  }

  return html;
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const generated = await generateOfflineHtml();
  const generatedHash = sha256Hex(generated);
  const byteSize = Buffer.byteLength(generated, 'utf8');

  if (checkOnly) {
    let existing = '';
    try {
      existing = await readFile(OFFLINE_HTML_PATH, 'utf8');
    } catch {
      console.error('serial/offline.html does not exist. Run: npm run build:serial');
      process.exitCode = 1;
      return;
    }
    if (existing !== generated) {
      const existingHash = sha256Hex(existing);
      console.error(
        `serial/offline.html is out of sync (disk ${existingHash.slice(0, 12)} != built ${generatedHash.slice(0, 12)}). Run: npm run build:serial`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`serial/offline.html is in sync (${byteSize} bytes, sha256 ${generatedHash.slice(0, 12)}).`);
    return;
  }

  await writeFile(OFFLINE_HTML_PATH, generated, 'utf8');
  console.log(`Built serial/offline.html (${byteSize} bytes, sha256 ${generatedHash.slice(0, 12)}).`);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const argPath = realpathSync(resolve(process.argv[1]));
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? argPath.toLowerCase() === selfPath.toLowerCase()
      : argPath === selfPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
