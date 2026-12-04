import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
const source = fileURLToPath(new URL('.', import.meta.url)),
  out = join(source, '../public/office');
await mkdir(out, { recursive: true });
const result = await build({
  absWorkingDir: source,
  entryPoints: ['word-entry.jsx'],
  outfile: join(out, 'word.js'),
  bundle: true,
  minify: true,
  legalComments: 'eof',
  format: 'esm',
  target: 'es2022',
  loader: { '.wasm': 'dataurl', '.woff2': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' },
  metafile: true,
});
const packages = new Set(
  Object.keys(result.metafile.inputs)
    .map((p) => p.match(/node_modules\/(?:.*\/node_modules\/)?(@[^/]+\/[^/]+|[^/]+)/)?.[1])
    .filter(Boolean),
);
let notices = 'Gitpolar Office browser editor\n';
for (const name of [...packages].sort()) {
  const dir = join(source, 'node_modules', name);
  for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE-MIT', 'COPYING']) {
    try {
      notices += '\n\n' + name + '\n' + (await readFile(join(dir, file), 'utf8'));
      break;
    } catch {}
  }
}
await writeFile(join(out, 'NOTICES.txt'), notices);

// Ship the server engine in the release so the NAS does not need an npm install.
await build({
  absWorkingDir: source,
  entryPoints: ['room-engine.mjs'],
  outfile: join(source, '../backend/office-engine.bundle.mjs'),
  external: ['@napi-rs/canvas'],
  platform: 'node',
  target: 'node24',
  bundle: true,
  minify: true,
  format: 'esm',
  legalComments: 'eof',
  define: { 'process.env.NODE_ENV': '"production"' },
});
