import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export const MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
});

export function mimeTypeFor(filePath) {
  const slashIdx = filePath.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx < 0) return 'text/plain; charset=utf-8';
  return MIME_BY_EXT[baseName.slice(dotIdx).toLowerCase()] || 'text/plain; charset=utf-8';
}

export function registerAlias(map, urlPath, targetFile, mimeType = mimeTypeFor(targetFile)) {
  map.set(urlPath, [targetFile, mimeType]);
}

export function registerPage(map, pageName, { srcDir = pageName, includeIndexHtml = true } = {}) {
  const target = `${srcDir}/index.html`;
  const htmlMime = MIME_BY_EXT['.html'];
  map.set(`/${pageName}`, [target, htmlMime]);
  map.set(`/${pageName}/`, [target, htmlMime]);
  if (includeIndexHtml) {
    map.set(`/${pageName}/index.html`, [target, htmlMime]);
  }
}

export function registerDirFiles(map, urlPrefix, files, srcDir = urlPrefix.replace(/^\/+|\/+$/g, '')) {
  const cleanUrlPrefix = urlPrefix === '/' ? '' : `/${urlPrefix.replace(/^\/+|\/+$/g, '')}`;
  const cleanSrcDir = srcDir.replace(/^\/+|\/+$/g, '');
  for (const file of files) {
    const target = cleanSrcDir ? `${cleanSrcDir}/${file}` : file;
    map.set(`${cleanUrlPrefix}/${file}`, [target, mimeTypeFor(target)]);
  }
}

export function registerJsModuleTree(map, urlPrefix, srcDir = urlPrefix.replace(/^\/+|\/+$/g, ''), rootDir = REPO_ROOT) {
  const cleanUrlPrefix = urlPrefix === '/' ? '' : `/${urlPrefix.replace(/^\/+|\/+$/g, '')}`;
  const cleanSrcDir = srcDir.replace(/^\/+|\/+$/g, '');
  const absBase = join(rootDir, ...cleanSrcDir.split('/'));
  if (!existsSync(absBase)) return;
  const walk = (absDir, relSuffix) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const nextRel = relSuffix ? `${relSuffix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(join(absDir, entry.name), nextRel);
      } else if (entry.isFile() && /^[A-Za-z0-9._-]+\.js$/.test(entry.name)) {
        const target = `${cleanSrcDir}/${nextRel}`;
        map.set(`${cleanUrlPrefix}/${nextRel}`, [target, MIME_BY_EXT['.js']]);
      }
    }
  };
  walk(absBase, '');
}

export function buildStaticAssetMap() {
  const map = new Map();

  // Office viewer
  registerPage(map, 'office', { srcDir: 'public/office' });
  registerDirFiles(map, '/office', [
    'page.js',
    'slides.js',
    'word.js',
    'word.css',
    'shell.css',
    'NOTICES.txt',
  ], 'public/office');

  // Standalone workbenches with standard 3-path HTML entrypoints
  const standardPages = [
    'serial',
    'links',
    'warehouse',
    'issues',
    'tasks',
    'exams',
    'homework',
    'dev-issues',
    'collab-docs',
    'notifications',
  ];
  for (const page of standardPages) {
    registerPage(map, page);
  }

  registerDirFiles(map, '/serial', ['bootstrap.js', 'app.js', 'styles.css', 'offline.html', 'LICENSE']);
  registerDirFiles(map, '/links', ['app.js']);
  registerDirFiles(map, '/warehouse', ['app.js', 'styles.css']);
  registerDirFiles(map, '/issues', ['app.js', 'styles.css']);
  registerDirFiles(map, '/tasks', ['app.js', 'styles.css']);

  registerDirFiles(map, '/exams', ['app.js', 'styles.css']);
  registerAlias(map, '/exams/scaffold.js', 'backend/exam-scaffold.mjs');
  registerDirFiles(map, '/exams', ['editor.js', 'editor-worker.js', 'editor.css'], 'public/exams');

  registerDirFiles(map, '/homework', ['app.js', 'styles.css']);
  registerDirFiles(map, '/dev-issues', ['app.js', 'styles.css']);
  registerDirFiles(map, '/collab-docs', ['app.js', 'styles.css']);
  registerDirFiles(map, '/notifications', ['app.js', 'styles.css']);

  // Firmware workbench
  registerPage(map, 'firmware');
  registerDirFiles(map, '/firmware', ['app.js', 'station.js', 'styles.css']);
  registerDirFiles(map, '/firmware', [
    'editor.js',
    'editor-worker.js',
    'editor.css',
    'station.zip',
    'LICENSE',
    'ThirdPartyNotices.txt',
  ], 'public/firmware');

  // Shared UI modules & stylesheets (add new ui/core/*.js entries here)
  registerDirFiles(map, '/ui', [
    'tools.css',
    'navigation.js',
    'appearance.js',
    'labels.js',
    'icons.js',
    'shell.js',
    'guide.js',
    'motion.js',
    'motion.css',
    'github-app.js',
    'repository-uploads.js',
    'collaboration.js',
    'collaboration.css',
    'github.css',
    'step-dimensions.js',
    'workspace-manifest.json',
  ]);
  registerDirFiles(map, '/ui/core', [
    'escape.js',
    'storage.js',
    'clipboard.js',
    'lifecycle.js',
    'notify-stream.js',
    'android-bridge.js',
    'modal.js',
  ]);

  // Albums workbench
  registerPage(map, 'albums', { includeIndexHtml: false });
  registerDirFiles(map, '/albums', [
    'ui.js',
    'ai.js',
    'pulls.js',
    'upload-queue.js',
    'vendor/serpent-selection.js',
    'vendor/serpent-layout.js',
    'ai.css',
    'app.js',
    'styles.css',
  ]);

  // Login & App return
  registerPage(map, 'login', { includeIndexHtml: false });
  registerDirFiles(map, '/login', [
    'app.js',
    'styles.css',
    'app-return.js',
    'app-return.css',
    'feishu-mark.png',
    'feishu-illustration.webp',
  ]);

  // Android App download page
  registerPage(map, 'app');
  registerDirFiles(map, '/app', ['styles.css', 'app.js']);

  // Procurement workbench
  registerPage(map, 'procurement');
  registerDirFiles(map, '/procurement', [
    'app.js',
    'disciplines.js',
    'screw-grade.js',
    'quanzhou-dfm.js',
    'images.js',
    'progress.js',
    'logistics.js',
    'flow-board.js',
    'quotes.js',
    'workbench.js',
    'leader-editor.js',
    'navigation.js',
    'navigation.css',
    'icons.svg',
    'styles.css',
  ]);
  registerAlias(map, '/procurement/categories.js', 'backend/procurement-categories.mjs');
  registerAlias(map, '/procurement/quote-result.js', 'backend/procurement-quote-result.mjs');
  registerAlias(map, '/procurement-viewer.js', 'public/procurement-viewer.js');

  // Admin console
  registerPage(map, 'admin');
  registerDirFiles(map, '/admin', ['admin.js', 'admin.css']);

  // Root application & CAD viewer assets
  registerAlias(map, '/', 'index.html');
  registerAlias(map, '/index.html', 'index.html');
  registerDirFiles(map, '/', [
    'cad-engine.js',
    'viewer.js',
    'cad-worker.js',
    'cad-vendor/occt-import-js.js',
    'cad-vendor/occt-import-js.wasm',
    'cad-vendor/LICENSE.occt-import-js.txt',
    'LICENSE.three.txt',
  ], 'public');
  registerDirFiles(map, '/tools', [
    'Export-SolidWorksPreview.ps1',
    'Export-SolidWorksProject.ps1',
  ], 'tools');
  registerDirFiles(map, '/', ['styles.css', 'demo.js', 'app.js', 'live.js'], '');
  registerDirFiles(map, '/assets', [
    'gitpolar-logo.png',
    'favicon.png',
    'fonts/MonaSansVF.woff2',
    'fonts/MonaSans-OFL.txt',
  ], 'assets');

  // Auto-register strictly allowlisted frontend ES module subdirectories
  for (const modDir of [
    'ui/core',
    'ui/root',
    'ui/github',
    'serial/modules',
    'exams/modules',
    'homework/modules',
    'admin/modules',
    'tasks/modules',
  ]) {
    registerJsModuleTree(map, `/${modDir}`, modDir);
  }

  return map;
}

export const staticAssets = buildStaticAssetMap();
