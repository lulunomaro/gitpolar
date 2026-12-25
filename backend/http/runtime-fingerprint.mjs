import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_ROOT_FILES = ['server.mjs', 'package.json'];
const OPTIONAL_ROOT_FILES = [
  'index.html',
  'app.js',
  'styles.css',
  'config/app-sync-backlog.json',
];

// Per-root caches: rootDir -> Map<relPath, { version: string, sha256: Buffer }>
const cachesByRoot = new Map();
// Single-flight promises per rootDir to coalesce concurrent /api/runtime polls
const inflightByRoot = new Map();

function normalizeRootDir(rootUrl) {
  if (!rootUrl) return resolve(fileURLToPath(new URL('../../', import.meta.url)));
  if (typeof rootUrl === 'string' && !rootUrl.startsWith('file:')) return resolve(rootUrl);
  return resolve(fileURLToPath(rootUrl));
}

function getFileCache(rootDir) {
  let cache = cachesByRoot.get(rootDir);
  if (!cache) {
    cache = new Map();
    cachesByRoot.set(rootDir, cache);
  }
  return cache;
}

async function walkRelativeFiles(baseDir, relPrefix, extPattern, { optional = false } = {}) {
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch (err) {
    if (optional && err?.code === 'ENOENT') return [];
    throw err;
  }
  const files = [];
  const subdirs = [];
  for (const entry of entries) {
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      subdirs.push(walkRelativeFiles(join(baseDir, entry.name), rel, extPattern, { optional: true }));
    } else if (entry.isFile() && extPattern.test(entry.name)) {
      files.push(rel);
    }
  }
  if (subdirs.length) {
    for (const nested of await Promise.all(subdirs)) {
      files.push(...nested);
    }
  }
  return files;
}

async function resolveFileSha256(rootDir, relPath, cache, { optional = false } = {}) {
  const absPath = join(rootDir, ...relPath.split('/'));
  let st;
  try {
    st = await stat(absPath, { bigint: true });
  } catch (err) {
    if (optional && err?.code === 'ENOENT') {
      cache.delete(relPath);
      return null;
    }
    throw err;
  }
  if (!st.isFile()) {
    if (optional) {
      cache.delete(relPath);
      return null;
    }
    throw new Error(`[runtime-fingerprint] expected regular file: ${relPath}`);
  }
  const version = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const cached = cache.get(relPath);
  if (cached?.version === version) {
    return { relPath, sha256: cached.sha256 };
  }
  const bytes = await readFile(absPath);
  const sha256 = createHash('sha256').update(bytes).digest();
  cache.set(relPath, { version, sha256 });
  return { relPath, sha256 };
}

async function scanRuntimeFingerprint(rootDir) {
  const cache = getFileCache(rootDir);
  const [backendFiles, uiFiles] = await Promise.all([
    walkRelativeFiles(join(rootDir, 'backend'), 'backend', /\.mjs$/),
    walkRelativeFiles(join(rootDir, 'ui'), 'ui', /\.(?:js|css|json)$/, { optional: true }),
  ]);
  backendFiles.sort();
  uiFiles.sort();

  const requiredPaths = [...REQUIRED_ROOT_FILES, ...backendFiles];
  const optionalPaths = [...OPTIONAL_ROOT_FILES, ...uiFiles];

  const [requiredHashes, optionalHashes] = await Promise.all([
    Promise.all(requiredPaths.map(rel => resolveFileSha256(rootDir, rel, cache, { optional: false }))),
    Promise.all(optionalPaths.map(rel => resolveFileSha256(rootDir, rel, cache, { optional: true }))),
  ]);

  const activeKeys = new Set();
  const digest = createHash('sha256');
  for (const item of requiredHashes) {
    if (!item) continue;
    activeKeys.add(item.relPath);
    digest.update(item.relPath).update('\0').update(item.sha256);
  }
  for (const item of optionalHashes) {
    if (!item) continue;
    activeKeys.add(item.relPath);
    digest.update(item.relPath).update('\0').update(item.sha256);
  }

  if (cache.size > activeKeys.size) {
    for (const key of cache.keys()) {
      if (!activeKeys.has(key)) cache.delete(key);
    }
  }

  return digest.digest('hex').slice(0, 16);
}

export function computeRuntimeFingerprint(rootUrl) {
  const rootDir = normalizeRootDir(rootUrl);
  const existing = inflightByRoot.get(rootDir);
  if (existing) return existing;
  const pending = scanRuntimeFingerprint(rootDir).finally(() => {
    if (inflightByRoot.get(rootDir) === pending) {
      inflightByRoot.delete(rootDir);
    }
  });
  inflightByRoot.set(rootDir, pending);
  return pending;
}

export async function createRuntimeTracker(rootUrl) {
  const rootDir = normalizeRootDir(rootUrl);
  const startedAt = new Date().toISOString();
  const pkgJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const version = pkgJson.version;
  const build = await computeRuntimeFingerprint(rootDir);
  return {
    service: 'gitpolar',
    version,
    build,
    startedAt,
    async getPayload() {
      return {
        service: 'gitpolar',
        version,
        build,
        startedAt,
        updateAvailable: (await computeRuntimeFingerprint(rootDir)) !== build,
      };
    },
  };
}
