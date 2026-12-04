import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';

const output = 'public/firmware';
await mkdir(output,{recursive:true});
const options = {bundle:true,format:'esm',target:'es2022',minify:true,legalComments:'eof',loader:{'.ttf':'dataurl'}};
await Promise.all([
  build({...options,entryPoints:['firmware/editor-source.js'],outfile:output+'/editor.js'}),
  build({...options,entryPoints:['node_modules/monaco-editor/esm/vs/editor/editor.worker.js'],outfile:output+'/editor-worker.js'}),
  ...['LICENSE','ThirdPartyNotices.txt'].map(file=>copyFile('node_modules/monaco-editor/'+file,output+'/'+file)),
]);
const zip = new ZipFile();
const done = pipeline(zip.outputStream,createWriteStream(output+'/station.zip'));
for (const file of ['station.py','toolchain.py','telemetry.py','code_editor.py','connect.ps1','station.example.json']) {
  zip.addFile('tools/firmware/'+file,file,{mtime:new Date('2020-01-01T00:00:00Z')});
}
zip.end();
await done;
