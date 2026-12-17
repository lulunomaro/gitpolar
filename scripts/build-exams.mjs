import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

const output = 'public/exams';
await mkdir(output, { recursive: true });
const options = {
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'eof',
  loader: { '.ttf': 'dataurl' },
};
await Promise.all([
  build({ ...options, entryPoints: ['exams/editor-source.js'], outfile: output + '/editor.js' }),
  build({ ...options, entryPoints: ['node_modules/monaco-editor/esm/vs/editor/editor.worker.js'], outfile: output + '/editor-worker.js' }),
]);
console.log('Built public/exams Monaco bundle');
