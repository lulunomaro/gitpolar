import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { officePreviewRoot, randomTmpRoot } from './config.mjs';
import { fail, json } from './auth.mjs';
const exec = promisify(execFile);
const active = new Map(),
  failures = new Map();
let running = 0;
const waiting = [];
function schedule(key, task) {
  if (active.has(key)) return active.get(key);
  if (waiting.length >= 12) fail(503, '预览任务较多，请稍后重试。');
  const work = (async () => {
    if (running >= 2) await new Promise((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await task();
    } finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  })().finally(() => active.delete(key));
  active.set(key, work);
  return work;
}
async function sandbox(folder, program, args) {
  if (process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'))
    fail(503, '此服务器尚未安装 Office 预览组件。');
  const mounts = [
    '/usr',
    '/bin',
    '/lib',
    '/lib64',
    '/etc/fonts',
    '/etc/libreoffice',
    '/etc/alternatives',
    '/etc/ld.so.cache',
    '/var/cache/fontconfig',
  ];
  const options = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'LC_ALL',
    'C.UTF-8',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
  ];
  for (const path of mounts.filter(existsSync)) options.push('--ro-bind', path, path);
  options.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    folder,
    '/work',
    '--chdir',
    '/work',
    '/usr/bin/prlimit',
    '--as=3221225472',
    '--fsize=402653184',
    '--cpu=120',
    '--',
    program,
    ...args,
  );
  return exec('/usr/bin/bwrap', options, { timeout: 150000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL' });
}
async function saveSequential(sourcePath, folder, targetName) {
  const stage = join(folder, `.${targetName}.${randomUUID()}.tmp`);
  try {
    await copyFile(sourcePath, stage);
    await rename(stage, join(folder, targetName));
  } catch (error) {
    await rm(stage, { force: true });
    throw error;
  }
}
async function prepare(folder, ext, source) {
  await mkdir(randomTmpRoot, { recursive: true });
  const temp = await mkdtemp(join(randomTmpRoot, 'office-convert-'));
  try {
    const name = 'source' + ext;
    await writeFile(join(temp, name), await source.bytes());
    const word = ext === '.doc',
      format = word ? 'docx:Office Open XML Text' : 'pdf:impress_pdf_Export';
    await sandbox(temp, '/usr/bin/soffice', [
      '-env:UserInstallation=file:///tmp/lo',
      '--headless',
      '--norestore',
      '--convert-to',
      format,
      '--outdir',
      '/work',
      '/work/' + name,
    ]);
    const out = word ? 'source.docx' : 'source.pdf';
    if (!(await stat(join(temp, out))).size) throw Error('empty render');
    let pages = 1;
    if (!word) {
      const { stdout } = await sandbox(temp, '/usr/bin/pdfinfo', ['source.pdf']);
      pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1]);
      if (!pages || pages > 2000) throw Error('unsupported page count');
    }
    await saveSequential(join(temp, out), folder, out);
    await writeFile(join(temp, 'ready.json'), JSON.stringify({ pages }));
    await saveSequential(join(temp, 'ready.json'), folder, 'ready.json');
    return { pages };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
async function getPage(folder, page) {
  const name = `page-${page}.jpg`,
    path = join(folder, name);
  if (existsSync(path)) return path;
  return schedule(path, async () => {
    await mkdir(randomTmpRoot, { recursive: true });
    const temp = await mkdtemp(join(randomTmpRoot, 'office-page-'));
    try {
      // 在 SSD 随机临时区渲染单页，再将成品 JPEG 顺序落盘到机械盘预览目录。
      await copyFile(join(folder, 'source.pdf'), join(temp, 'source.pdf'));
      await sandbox(temp, '/usr/bin/pdftoppm', [
        '-f',
        String(page),
        '-l',
        String(page),
        '-scale-to',
        '1500',
        '-singlefile',
        '-jpeg',
        '-jpegopt',
        'quality=85',
        'source.pdf',
        'page',
      ]);
      await saveSequential(join(temp, 'page.jpg'), folder, name);
      return path;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
}
export async function officePreview(req, res, repo, ref, path, action, params, sourceFor) {
  const ext = extname(path).toLowerCase(),
    word = ext === '.doc';
  if (
    !['.ppt', '.pptx', '.pps', '.ppsx', '.odp', '.doc'].includes(ext) ||
    ((action === 'office/document') !== word && action !== 'office/preview')
  )
    fail(415, '不支持此预览格式。');
  const source = await sourceFor(repo, ref, path, 128 * 1024 * 1024);
  const folder = join(
    officePreviewRoot,
    'v1',
    repo.id,
    (source.file.lfsOid || source.file.oid) + ext,
  );
  const bad = failures.get(folder);
  if (bad && bad > Date.now()) fail(422, '文档转换失败。请确认文件能够打开，并且未设置密码。');
  let meta;
  try {
    meta = JSON.parse(await readFile(join(folder, 'ready.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(folder, { recursive: true });
    const work = schedule(folder, () => prepare(folder, ext, source));
    work.catch((error) => {
      if (!failures.has(folder)) {
        console.error('Office preview:', String(error.message).slice(-350));
        failures.set(folder, Date.now() + 30000);
        const timer = setTimeout(() => failures.delete(folder), 31000);
        timer.unref();
      }
    });
    if (action === 'office/preview') {
      res.setHeader('Retry-After', '2');
      return json(res, { state: 'preparing' }, 202);
    }
    meta = await work;
  }
  if (action === 'office/preview') return json(res, { state: 'ready', pages: meta.pages, ref });
  const page = Number(params.get('page') || 1);
  if (!Number.isInteger(page) || page < 1 || page > meta.pages) fail(400, '页码超出范围。');
  const output = word ? join(folder, 'source.docx') : await getPage(folder, page);
  res.setHeader(
    'Content-Type',
    word ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'image/jpeg',
  );
  res.setHeader('Content-Length', (await stat(output)).size);
  await pipeline(createReadStream(output), res);
}
